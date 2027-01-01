// macOS Node-API addon for the character preview’s Mach connection, non-activating windows and message boxes that do not hold the
// main loop.
// This process checks in
// `<bundle id>.preview.<pid>`; the renderer gets the name as `--agentic-complex-preview-rendezvous`, looks it up and says `hello`
// with its own receive port. rendezvous(), start(onMessage), send(json), stop(),
// setPreventsActivation(nativeWindowHandle), setBlur(nativeWindowHandle, json), showAlert(json, onAnswer).
#import <AppKit/AppKit.h>
#import <IOSurface/IOSurface.h>
#import <QuartzCore/QuartzCore.h>
#include <bootstrap.h>
#include <mach/mach.h>
#include <node_api.h>
#include <objc/message.h>
#include <stddef.h>
#include <string.h>
#include <unistd.h>

#define MAX_JSON 8192
#define WIRE_ID 0x45575056
#define SEND_TIMEOUT_MS 100

/** Both directions; sent as `offsetof(json) + length` rounded up to 4. */
typedef struct {
  mach_msg_header_t header;
  mach_msg_body_t body;
  mach_msg_port_descriptor_t port;
  uint64_t sequence;
  uint32_t length;
  char json[MAX_JSON];
} EWPreviewWire;

typedef struct {
  EWPreviewWire wire;
  mach_msg_trailer_t trailer;
} EWPreviewReceive;

/** The rendezvous port's messages arrive on this queue, and start, send and stop run their Mach part on it. */
static dispatch_queue_t queue;
static char rendezvousName[512];
static mach_port_t rendezvousPort = MACH_PORT_NULL;
static dispatch_source_t source;
/** Queue only: the host's port from its last `hello`, and the JS connection as the queue sees it. */
static mach_port_t host = MACH_PORT_NULL;
static bool started, connectPending;
/** Sends of a started connection before any host said hello, in order; flushed after `connected`. The renderer takes seconds to
 *  start, and the page sends `view` and `load` at once. */
#define MAX_PENDING 16
static char *pending[MAX_PENDING];
static size_t pendingLength[MAX_PENDING], pendingCount;
static uint64_t startedToken;
/** Made once and kept: an old connection's events can still be in flight when start replaces the receiver. */
static napi_threadsafe_function tsfn;
static napi_ref receiver;
/** Bumped by start and stop on the JS thread; a message of an older connection is dropped there. */
static uint64_t generation;

typedef struct {
  uint64_t token;
  char *json;
  size_t length;
  IOSurfaceRef surface;
  uint64_t sequence;
} Delivery;

static void Throw(napi_env env, const char *message) { napi_throw_type_error(env, NULL, message); }

static void ReleaseSurface(napi_env env, void *data, void *hint) { CFRelease((IOSurfaceRef)data); }

static void SetUint(napi_env env, napi_value object, const char *name, double value) {
  napi_value n;
  napi_create_double(env, value, &n);
  napi_set_named_property(env, object, name, n);
}

/** `{handle: Buffer(8) holding this process's IOSurfaceRef, width, height}`; the ref lives as long as the object. */
static napi_value SurfaceObject(napi_env env, IOSurfaceRef surface) {
  napi_value result, buffer;
  napi_create_object(env, &result);
  napi_create_buffer_copy(env, sizeof(surface), &surface, NULL, &buffer);
  napi_set_named_property(env, result, "handle", buffer);
  SetUint(env, result, "width", IOSurfaceGetWidth(surface));
  SetUint(env, result, "height", IOSurfaceGetHeight(surface));
  CFRetain(surface);
  napi_add_finalizer(env, result, (void *)surface, ReleaseSurface, NULL, NULL);
  return result;
}

static void CallJS(napi_env env, napi_value unused, void *context, void *data) {
  Delivery *d = data;
  if (env != NULL && d->token == generation && receiver != NULL) {
    napi_value args[3], global, callback;
    napi_get_reference_value(env, receiver, &callback);
    napi_create_string_utf8(env, d->json, d->length, &args[0]);
    if (d->surface) args[1] = SurfaceObject(env, d->surface);
    else napi_get_null(env, &args[1]);
    napi_create_double(env, (double)d->sequence, &args[2]);
    napi_get_global(env, &global);
    napi_call_function(env, global, callback, 3, args, NULL);
  }
  if (d->surface) CFRelease(d->surface);
  free(d->json);
  free(d);
}

/** Queue only. Takes `surface`'s reference. */
static void Deliver(const char *json, size_t length, IOSurfaceRef surface, uint64_t sequence) {
  Delivery *d = calloc(1, sizeof(Delivery));
  d->token = startedToken;
  d->json = malloc(length);
  memcpy(d->json, json, length);
  d->length = length;
  d->surface = surface;
  d->sequence = sequence;
  if (napi_call_threadsafe_function(tsfn, d, napi_tsfn_nonblocking) != napi_ok) {
    if (d->surface) CFRelease(d->surface);
    free(d->json);
    free(d);
  }
}

/** Queue only. False when `to` is null or the send fails within the timeout. */
static bool SendWire(mach_port_t to, const char *json, size_t length) {
  if (to == MACH_PORT_NULL || length == 0 || length > MAX_JSON) return false;
  static EWPreviewWire message;
  memset(&message, 0, offsetof(EWPreviewWire, json));
  message.header.msgh_bits = MACH_MSGH_BITS(MACH_MSG_TYPE_COPY_SEND, 0) | MACH_MSGH_BITS_COMPLEX;
  message.header.msgh_size = (mach_msg_size_t)(offsetof(EWPreviewWire, json) + ((length + 3) & ~(size_t)3));
  message.header.msgh_remote_port = to;
  message.header.msgh_id = WIRE_ID;
  message.body.msgh_descriptor_count = 0;
  message.length = (uint32_t)length;
  memcpy(message.json, json, length);
  memset(message.json + length, 0, ((length + 3) & ~(size_t)3) - length);
  return mach_msg(&message.header, MACH_SEND_MSG | MACH_SEND_TIMEOUT, message.header.msgh_size, 0, MACH_PORT_NULL, SEND_TIMEOUT_MS,
                  MACH_PORT_NULL) == MACH_MSG_SUCCESS;
}

static bool SendText(mach_port_t to, const char *json) { return SendWire(to, json, strlen(json)); }

static const char CONNECTED[] = "{\"event\":\"connected\"}";
static const char DISCONNECTED[] = "{\"event\":\"disconnected\"}";

/** Queue only: drops the host's right and its dead-name request. */
static void ForgetHost(void) {
  if (host == MACH_PORT_NULL) return;
  mach_port_t previous = MACH_PORT_NULL;
  if (mach_port_request_notification(mach_task_self(), host, MACH_NOTIFY_DEAD_NAME, 0, MACH_PORT_NULL, MACH_MSG_TYPE_MAKE_SEND_ONCE,
                                     &previous) == KERN_SUCCESS && previous != MACH_PORT_NULL) {
    mach_port_deallocate(mach_task_self(), previous);
  }
  mach_port_deallocate(mach_task_self(), host);
  host = MACH_PORT_NULL;
}

/** Queue only. */
static void DropPending(void) {
  for (size_t i = 0; i < pendingCount; i++) free(pending[i]);
  pendingCount = 0;
}

/** Queue only: the JS connection ends with one `disconnected`. */
static void EndStarted(void) {
  if (!started) return;
  Deliver(DISCONNECTED, strlen(DISCONNECTED), NULL, 0);
  started = false;
  connectPending = false;
  DropPending();
}

/** Queue only. `port` is the hello's send right. */
static void Hello(mach_port_t port) {
  // A hello over a live host is a new host: the old one's connection is over.
  if (host != MACH_PORT_NULL) {
    EndStarted();
    ForgetHost();
  }
  mach_port_t previous = MACH_PORT_NULL;
  if (mach_port_request_notification(mach_task_self(), port, MACH_NOTIFY_DEAD_NAME, 1, rendezvousPort, MACH_MSG_TYPE_MAKE_SEND_ONCE,
                                     &previous) != KERN_SUCCESS) {
    mach_port_deallocate(mach_task_self(), port);
    return;
  }
  if (previous != MACH_PORT_NULL) mach_port_deallocate(mach_task_self(), previous);
  host = port;
  if (started && connectPending) {
    connectPending = false;
    bool sent = SendText(host, CONNECTED);
    for (size_t i = 0; sent && i < pendingCount; i++) sent = SendWire(host, pending[i], pendingLength[i]);
    if (!sent) EndStarted();
  }
  DropPending();
}

/** Queue only: the kernel's dead-name notification carries one more reference to the name. */
static void DeadName(mach_port_name_t name) {
  if (name == MACH_PORT_NULL) return;
  mach_port_type_t type = 0;
  if (mach_port_type(mach_task_self(), name, &type) != KERN_SUCCESS || !(type & MACH_PORT_TYPE_DEAD_NAME)) return;
  // A host ForgetHost dropped after this notification was queued: only the notification's reference is left.
  if (name != host) {
    mach_port_deallocate(mach_task_self(), name);
    return;
  }
  mach_port_deallocate(mach_task_self(), name);
  mach_port_deallocate(mach_task_self(), name);
  host = MACH_PORT_NULL;
  EndStarted();
}

/** Queue only: one received message; a dropped one has its rights destroyed. */
static void Take(EWPreviewReceive *r) {
  mach_msg_header_t *h = &r->wire.header;
  if (h->msgh_id == MACH_NOTIFY_DEAD_NAME && h->msgh_size >= offsetof(mach_dead_name_notification_t, trailer)) {
    DeadName(((mach_dead_name_notification_t *)h)->not_port);
    return;
  }
  bool complex = (h->msgh_bits & MACH_MSGH_BITS_COMPLEX) != 0;
  uint32_t count = complex ? r->wire.body.msgh_descriptor_count : 0;
  bool valid = h->msgh_id == WIRE_ID && h->msgh_size >= offsetof(EWPreviewWire, json) && count <= 1 &&
               (count == 0 || r->wire.port.type == MACH_MSG_PORT_DESCRIPTOR) && r->wire.length >= 1 && r->wire.length <= MAX_JSON &&
               h->msgh_size >= offsetof(EWPreviewWire, json) + r->wire.length;
  if (!valid) {
    mach_msg_destroy(h);
    return;
  }
  mach_port_t port = count == 1 ? r->wire.port.name : MACH_PORT_NULL;
  const char *json = r->wire.json;
  size_t length = r->wire.length;
  static const char hello[] = "{\"event\":\"hello\"}";
  if (length == strlen(hello) && memcmp(json, hello, length) == 0) {
    if (port != MACH_PORT_NULL) Hello(port);
    return;
  }
  if (!started) {
    if (port != MACH_PORT_NULL) mach_port_deallocate(mach_task_self(), port);
    return;
  }
  IOSurfaceRef surface = NULL;
  if (port != MACH_PORT_NULL) {
    surface = IOSurfaceLookupFromMachPort(port);
    mach_port_deallocate(mach_task_self(), port);
  }
  Deliver(json, length, surface, r->wire.sequence);
}

/** Queue only: everything waiting on the rendezvous port. */
static void Drain(void) {
  static EWPreviewReceive r;
  for (;;) {
    kern_return_t kr = mach_msg(&r.wire.header, MACH_RCV_MSG | MACH_RCV_TIMEOUT, 0, sizeof(r), rendezvousPort, 0, MACH_PORT_NULL);
    // Without MACH_RCV_LARGE an oversized message is dequeued and destroyed.
    if (kr == MACH_RCV_TOO_LARGE) continue;
    if (kr != MACH_MSG_SUCCESS) return;
    Take(&r);
  }
}

/** The name, checked in on the first call that succeeds; the queue and its receive source with it. */
static const char *Rendezvous(void) {
  if (!queue) queue = dispatch_queue_create("agentic-complex.preview", DISPATCH_QUEUE_SERIAL);
  if (rendezvousName[0] == 0) {
    NSString *identifier = NSBundle.mainBundle.bundleIdentifier ?: @"local.agenticcomplex.companion";
    snprintf(rendezvousName, sizeof(rendezvousName), "%s.preview.%d", identifier.UTF8String, getpid());
  }
  if (rendezvousPort == MACH_PORT_NULL) {
    mach_port_t port = MACH_PORT_NULL;
    // A failed check-in leaves the preview without a host: every send is false.
    if (bootstrap_check_in(bootstrap_port, rendezvousName, &port) != KERN_SUCCESS) return rendezvousName;
    rendezvousPort = port;
    // The default queue of 5 would make a burst (the kept sends, frames with stats) time out on both sides.
    mach_port_limits_t limits = {.mpl_qlimit = MACH_PORT_QLIMIT_LARGE};
    mach_port_set_attributes(mach_task_self(), rendezvousPort, MACH_PORT_LIMITS_INFO, (mach_port_info_t)&limits, MACH_PORT_LIMITS_INFO_COUNT);
    source = dispatch_source_create(DISPATCH_SOURCE_TYPE_MACH_RECV, rendezvousPort, 0, queue);
    dispatch_source_set_event_handler(source, ^{ Drain(); });
    dispatch_resume(source);
  }
  return rendezvousName;
}

static bool StringArg(napi_env env, napi_value value, char *out, size_t size, size_t *length) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) return false;
  return napi_get_value_string_utf8(env, value, out, size, length) == napi_ok;
}

// rendezvous(): string, the bootstrap name the renderer gets as --agentic-complex-preview-rendezvous; the same on every call.
static napi_value RendezvousJS(napi_env env, napi_callback_info info) {
  napi_value result;
  napi_create_string_utf8(env, Rendezvous(), NAPI_AUTO_LENGTH, &result);
  return result;
}

static void SetReceiver(napi_env env, napi_value callback) {
  generation++;
  if (receiver) napi_delete_reference(env, receiver);
  receiver = NULL;
  if (callback) napi_create_reference(env, callback, 1, &receiver);
}

// start(onMessage: (json: string, surface: object | null, sequence: number) => void): drops
// any earlier connection and sends the host `connected`, or does so right after the next hello when no host has said one. The
// host's dead port, a new host's hello, and a host that does not take `connected` or a kept send, come as
// `{"event":"disconnected"}`.
static napi_value Start(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  napi_valuetype type = napi_undefined;
  if (argc == 1) napi_typeof(env, argv[0], &type);
  if (type != napi_function) {
    Throw(env, "start(onMessage)");
    return NULL;
  }
  SetReceiver(env, argv[0]);
  if (!tsfn) {
    napi_value resource;
    napi_create_string_utf8(env, "preview", NAPI_AUTO_LENGTH, &resource);
    napi_create_threadsafe_function(env, NULL, NULL, resource, 0, 1, NULL, NULL, NULL, CallJS, &tsfn);
    // Mach events alone must not keep Node's event loop alive.
    napi_unref_threadsafe_function(env, tsfn);
  }
  Rendezvous();
  uint64_t token = generation;
  dispatch_sync(queue, ^{
    started = rendezvousPort != MACH_PORT_NULL;
    startedToken = token;
    DropPending();
    connectPending = host == MACH_PORT_NULL;
    if (!connectPending && !SendText(host, CONNECTED)) EndStarted();
  });
  return NULL;
}

// send(json: string): boolean. Before the first host's hello it is kept (at most 16) and sent after `connected`. False when not
// started, over 8192 bytes, past those 16, or when the send fails.
static napi_value Send(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1], result;
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  // Room for the longest character past the limit: a cut one is left out of the length, which would then fit.
  static char json[MAX_JSON + 5];
  size_t length = 0;
  if (argc < 1 || !StringArg(env, argv[0], json, sizeof(json), &length)) {
    Throw(env, "send(json)");
    return NULL;
  }
  __block bool sent = false;
  if (queue && length <= MAX_JSON) dispatch_sync(queue, ^{
    if (!started) return;
    if (!connectPending) { sent = SendWire(host, json, length); return; }
    if (pendingCount == MAX_PENDING) return;
    pending[pendingCount] = malloc(length);
    memcpy(pending[pendingCount], json, length);
    pendingLength[pendingCount++] = length;
    sent = true;
  });
  napi_get_boolean(env, sent, &result);
  return result;
}

// stop(): sends the host `disconnected`; nothing more of this connection reaches onMessage.
static napi_value Stop(napi_env env, napi_callback_info info) {
  SetReceiver(env, NULL);
  if (queue) {
    dispatch_sync(queue, ^{
      if (started) SendText(host, DISCONNECTED);
      started = false;
      connectPending = false;
      DropPending();
    });
  }
  return NULL;
}

// setPreventsActivation(handle: Buffer, brushCanvas?: boolean): boolean. `handle` is BrowserWindow.getNativeWindowHandle() (an NSView *); clicks in its
// window then leave the app inactive. Main thread only. False when the window does not answer the private selector.
static napi_value SetPreventsActivation(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2], result;
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  bool isBuffer = false;
  void *data = NULL;
  size_t length = 0;
  if (argc >= 1) napi_is_buffer(env, argv[0], &isBuffer);
  if (isBuffer) napi_get_buffer_info(env, argv[0], &data, &length);
  if (!isBuffer || length != sizeof(void *)) {
    Throw(env, "setPreventsActivation(nativeWindowHandle)");
    return NULL;
  }
  NSView *view = (__bridge NSView *)(*(void **)data);
  NSWindow *window = view.window;
  // The canvas animates its strokes. A second AppKit zoom leaves a full-screen window
  // in the compositor after Electron has destroyed it and retired its capture identity.
  bool brushCanvas = false;
  if (argc == 2 && napi_get_value_bool(env, argv[1], &brushCanvas) != napi_ok) {
    Throw(env, "brushCanvas must be a boolean");
    return NULL;
  }
  if (brushCanvas) window.animationBehavior = NSWindowAnimationBehaviorNone;
  SEL selector = NSSelectorFromString(@"_setPreventsActivation:");
  BOOL ok = [window respondsToSelector:selector];
  if (ok) ((void (*)(id, SEL, BOOL))objc_msgSend)(window, selector, YES);
  napi_get_boolean(env, ok, &result);
  return result;
}

/** The blurred desktop under a window's page. It covers the content view and is flipped: its coordinates are the page's. */
@interface EWBlurView : NSView
@property(readonly) NSVisualEffectView *glass;
@end

@implementation EWBlurView
- (BOOL)isFlipped { return YES; }

- (instancetype)initWithFrame:(NSRect)frame mask:(NSDictionary *)mask {
  self = [super initWithFrame:frame];
  self.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  self.wantsLayer = YES;
  self.layer.mask = [CAShapeLayer layer];
  _glass = [[NSVisualEffectView alloc] initWithFrame:NSZeroRect];
  _glass.blendingMode = NSVisualEffectBlendingModeBehindWindow;
  _glass.state = NSVisualEffectStateActive;
  _glass.material = NSVisualEffectMaterialHUDWindow;
  _glass.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
  _glass.wantsLayer = YES;
  CGImageRef picture = [[[NSImage alloc] initWithContentsOfFile:mask[@"file"]] CGImageForProposedRect:NULL context:nil hints:nil];
  if (picture) {
    CGFloat w = CGImageGetWidth(picture) / 2.0, h = CGImageGetHeight(picture) / 2.0, left = [mask[@"left"] doubleValue], bottom = [mask[@"bottom"] doubleValue];
    CALayer *shape = [CALayer layer];
    shape.contents = (__bridge id)picture;
    shape.contentsScale = 2;
    shape.contentsCenter = CGRectMake(left / w, bottom / h, 1 - (left + [mask[@"right"] doubleValue]) / w, 1 - ([mask[@"top"] doubleValue] + bottom) / h);
    _glass.layer.mask = shape;
  } else {
    _glass.layer.cornerRadius = 9;
    _glass.layer.masksToBounds = YES;
  }
  [self addSubview:_glass];
  return self;
}
@end

static CGRect RectOf(NSDictionary<NSString *, NSNumber *> *r) {
  return CGRectMake(r[@"x"].doubleValue, r[@"y"].doubleValue, r[@"width"].doubleValue, r[@"height"].doubleValue);
}

// setBlur(handle: Buffer, json: string): void. `json` is null, which removes it, or {x, y, width, height, alpha, clip, holes, mask}:
// `clip` {x, y, width, height, radius} is all that shows of it now, `mask` {file, top, left, bottom, right} the nine-slice picture of
// its shape at 2x, taken when the blur is made; without the picture its corners are round. Main thread only.
static napi_value SetBlur(napi_env env, napi_callback_info info) {
  size_t argc = 2, handle = 0, length = 0;
  napi_value argv[2];
  void *data = NULL;
  char json[MAX_JSON];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2 || napi_get_buffer_info(env, argv[0], &data, &handle) != napi_ok || handle != sizeof(void *)
      || !StringArg(env, argv[1], json, sizeof(json), &length)) {
    Throw(env, "setBlur(nativeWindowHandle, json)");
    return NULL;
  }
  NSView *content = ((__bridge NSView *)(*(void **)data)).window.contentView;
  EWBlurView *view = nil;
  for (NSView *v in content.subviews) if ([v isKindOfClass:EWBlurView.class]) view = (EWBlurView *)v;
  NSDictionary *blur = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:json length:length] options:NSJSONReadingFragmentsAllowed error:NULL];
  if (![blur isKindOfClass:NSDictionary.class]) {
    [view removeFromSuperview];
    return NULL;
  }
  [CATransaction begin];
  CATransaction.disableActions = YES;
  if (!view) {
    view = [[EWBlurView alloc] initWithFrame:content.bounds mask:blur[@"mask"]];
    [content addSubview:view positioned:NSWindowBelow relativeTo:nil];
  }
  double radius = [blur[@"clip"][@"radius"] doubleValue];
  CGPathRef path = CGPathCreateWithRoundedRect(RectOf(blur[@"clip"]), radius, radius, NULL);
  for (NSDictionary *hole in blur[@"holes"]) {
    CGPathRef cut = CGPathCreateWithRect(RectOf(hole), NULL), rest = CGPathCreateCopyBySubtractingPath(path, cut, false);
    CGPathRelease(cut);
    CGPathRelease(path);
    path = rest;
  }
  ((CAShapeLayer *)view.layer.mask).path = path;
  CGPathRelease(path);
  view.glass.frame = RectOf(blur);
  view.glass.layer.mask.frame = view.glass.bounds;
  view.alphaValue = [blur[@"alpha"] doubleValue];
  [CATransaction commit];
  return NULL;
}

/** A message box on the screen: its buttons answer it and take it away. */
@interface EWAlert : NSObject
@property NSAlert *alert;
@property napi_threadsafe_function answered;
@end

/** Main thread only: the boxes on screen, which nothing else keeps. */
static NSMutableSet<EWAlert *> *alerts;

@implementation EWAlert
- (void)pressed:(NSButton *)button {
  [self.alert.window orderOut:nil];
  napi_call_threadsafe_function(self.answered, (void *)button.tag, napi_tsfn_nonblocking);
  napi_release_threadsafe_function(self.answered, napi_tsfn_release);
  [alerts removeObject:self];
}
@end

static void AnswerJS(napi_env env, napi_value onAnswer, void *context, void *data) {
  if (env == NULL) return;
  napi_value global, button;
  napi_get_global(env, &global);
  napi_create_int64(env, (int64_t)data, &button);
  napi_call_function(env, global, onAnswer, 1, &button, NULL);
}

// showAlert(json: string, onAnswer: (button: number) => void): void. `json` is {type, message, detail, buttons, defaultId, cancelId}
// as Electron's message box has them. -[NSAlert runModal] would run the main thread's loop inside itself, and no JS, until the
// answer. Main thread only.
static napi_value ShowAlert(napi_env env, napi_callback_info info) {
  size_t argc = 2, length = 0;
  napi_value argv[2], resource;
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2 || napi_get_value_string_utf8(env, argv[0], NULL, 0, &length) != napi_ok) {
    Throw(env, "showAlert(json, onAnswer)");
    return NULL;
  }
  NSMutableData *json = [NSMutableData dataWithLength:length + 1];
  napi_get_value_string_utf8(env, argv[0], json.mutableBytes, length + 1, &length);
  json.length = length;
  NSDictionary *box = [NSJSONSerialization JSONObjectWithData:json options:0 error:NULL];
  EWAlert *shown = [EWAlert new];
  napi_threadsafe_function answered;
  napi_create_string_utf8(env, "alert", NAPI_AUTO_LENGTH, &resource);
  if (napi_create_threadsafe_function(env, argv[1], NULL, resource, 0, 1, NULL, NULL, NULL, AnswerJS, &answered) != napi_ok) {
    Throw(env, "showAlert(json, onAnswer)");
    return NULL;
  }
  shown.answered = answered;
  NSAlert *alert = shown.alert = [NSAlert new];
  alert.messageText = box[@"message"];
  alert.informativeText = box[@"detail"] ?: @"";
  alert.alertStyle = [box[@"type"] isEqual:@"warning"] ? NSAlertStyleCritical : NSAlertStyleInformational;
  NSArray<NSString *> *titles = box[@"buttons"];
  for (NSUInteger i = 0; i < titles.count; i++) {
    NSButton *button = [alert addButtonWithTitle:titles[i]];
    button.tag = i;
    button.target = shown;
    button.action = @selector(pressed:);
    button.keyEquivalent = i == [box[@"defaultId"] unsignedIntegerValue] ? @"\r" : i == [box[@"cancelId"] unsignedIntegerValue] ? @"\e" : @"";
  }
  if (!alerts) alerts = [NSMutableSet set];
  [alerts addObject:shown];
  [alert layout];
  alert.window.level = NSModalPanelWindowLevel;
  [alert.window center];
  // As runModal does: this app is seldom the active one, and Return and Esc go to the one that is.
  [NSApp activate];
  [alert.window makeKeyAndOrderFront:nil];
  return NULL;
}

// CGEvent.timestamp uses uptime nanoseconds.
static napi_value InputTime(napi_env env, napi_callback_info info) {
  napi_value seconds;
  napi_create_double(env, clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1e9, &seconds);
  return seconds;
}

NAPI_MODULE_INIT() {
  const napi_property_descriptor functions[] = {
    { "inputTime", NULL, InputTime, NULL, NULL, NULL, napi_default, NULL },
    { "rendezvous", NULL, RendezvousJS, NULL, NULL, NULL, napi_default, NULL },
    { "start", NULL, Start, NULL, NULL, NULL, napi_default, NULL },
    { "send", NULL, Send, NULL, NULL, NULL, napi_default, NULL },
    { "stop", NULL, Stop, NULL, NULL, NULL, napi_default, NULL },
    { "setPreventsActivation", NULL, SetPreventsActivation, NULL, NULL, NULL, napi_default, NULL },
    { "setBlur", NULL, SetBlur, NULL, NULL, NULL, napi_default, NULL },
    { "showAlert", NULL, ShowAlert, NULL, NULL, NULL, napi_default, NULL },
  };
  napi_define_properties(env, exports, sizeof(functions) / sizeof(functions[0]), functions);
  return exports;
}
