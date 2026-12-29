// For preview-addon.test.ts: stands in for the calls that put a message box in front, so no box shows and no app is activated.
// watch() starts it; taken() is what was asked, in order; press(key) clicks the button of that key in the last box.
#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#include <node_api.h>

static NSString *asked = @"";
static NSWindow *box;

static void Stand(Class c, SEL selector, id block) {
  method_setImplementation(class_getInstanceMethod(c, selector), imp_implementationWithBlock(block));
}

static napi_value Watch(napi_env env, napi_callback_info info) {
  [NSApplication sharedApplication];
  Stand(NSApplication.class, @selector(activate), ^(id app) { asked = [asked stringByAppendingString:@"activate "]; });
  Stand(NSWindow.class, @selector(makeKeyAndOrderFront:), ^(NSWindow *window, id sender) {
    asked = [asked stringByAppendingString:@"front "];
    box = window;
  });
  return NULL;
}

static napi_value Taken(napi_env env, napi_callback_info info) {
  napi_value result;
  napi_create_string_utf8(env, asked.UTF8String, NAPI_AUTO_LENGTH, &result);
  return result;
}

static NSButton *ButtonOf(NSView *view, NSString *key) {
  if ([view isKindOfClass:NSButton.class] && [((NSButton *)view).keyEquivalent isEqual:key]) return (NSButton *)view;
  for (NSView *v in view.subviews) {
    NSButton *found = ButtonOf(v, key);
    if (found) return found;
  }
  return nil;
}

static napi_value Press(napi_env env, napi_callback_info info) {
  size_t argc = 1, length = 0;
  napi_value key;
  char text[8] = "";
  napi_get_cb_info(env, info, &argc, &key, NULL, NULL);
  napi_get_value_string_utf8(env, key, text, sizeof(text), &length);
  [ButtonOf(box.contentView, @(text)) performClick:nil];
  return NULL;
}

NAPI_MODULE_INIT() {
  napi_property_descriptor functions[] = {
    { "watch", NULL, Watch, NULL, NULL, NULL, napi_default, NULL },
    { "taken", NULL, Taken, NULL, NULL, NULL, napi_default, NULL },
    { "press", NULL, Press, NULL, NULL, NULL, napi_default, NULL },
  };
  napi_define_properties(env, exports, sizeof(functions) / sizeof(functions[0]), functions);
  return exports;
}
