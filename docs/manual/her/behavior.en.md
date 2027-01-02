---
id: behavior
group: her
title: What she does on her own
order: 11
target: {"page":"settings","group":"desktop","item":"beh.stay"}
related: move, touch, sleep, window-play, focus
---

When nobody pays attention to her, the Operator still has things to do: she drinks tea, reads, stretches, walks around and looks at the window you are using. When you are busy, she goes quiet. All of this happens by itself. This page explains how to change it.

## An ordinary day

She picks something to do by the time of day, how tired she is and what you are doing. She does it for one or two minutes up to a few minutes, then changes. Some motions depend on whether the Operator has them.

| When | What she is more likely to do |
| --- | --- |
| 7:00 to 12:00 | Walk around, stretch |
| 14:00 to 17:00 | Drink tea |
| 19:00 to 23:00 | Read |
| 23:00 to 7:00 | Sit, and walk very little |
| She has a task running, or you are in a focus session | Look thoughtful |
| Something waits for your approval | Stop and wait for you |

When [Screen Awareness](app:features/plugins.screen_awareness) is on, she also matches what you are doing: you read an article, she picks up a book; you write code, she sits quietly or looks at your window.

The first time you are at the computer after 5:00 each day, she says good morning, and mentions a holiday when it is one, or her own birthday. On your birthday she wishes you a happy birthday instead; that needs a birthday you confirmed in her [Memory](../talk/memory.en.md). If Do Not Disturb is on, she is dancing or you are in full screen, she waits until that ends. If there is no chance that day, she skips it.

When you are away for a long time, she falls asleep. See [When she sleeps](sleep.en.md).

## When you are busy

| What you are doing | What she does |
| --- | --- |
| Typing | She does not walk across the window you type in, and does not get up on a window; if she already sits on one, she stays. When you ask her to walk, she walks. What she wants to say she still says aloud |
| Camera or microphone on, for example in a meeting | She walks to the edge of the screen and stays there, and does not start a conversation. If she is sitting, or you chose **Stay in Place**, she stays where she is |
| Watching a video, playing a full-screen game | Same as above |
| A [focus session](../talk/focus.en.md) is running | She does not start small talk |
| You turned on **Do Not Disturb** | She does not start a conversation or look at the screen; she still sits, reads and walks as usual. See [Quick Wheel](wheel.en.md) |
| Recording or sharing the screen, or in a meeting app’s call on a Mac | See [Show or hide her](hide.en.md) |

For how she gets out of your way when she covers something, see [Playing with windows](../look/window-play.en.md). To change how often she starts talking, see [AI Chat](../talk/ai-chat.en.md).

## Stop her from walking around

Set [Movement Mode](app:settings/desktop/beh.stay) to **Stay in Place**. She then stays only where you put her. She still sits down, reads and answers you, but she does not move aside when she covers something. The default is **Free Roam**.

## Expressions, gaze and clothing

All in [Settings › Operator](app:settings/behavior/beh.mouse). They apply to every Operator.

| Setting | Effect | Default |
| --- | --- | --- |
| [Look at the Mouse Pointer](app:settings/behavior/beh.mouse) | She looks at the mouse while it moves, and looks elsewhere about 4 seconds after it stops | On |
| [Greet on Wake or Unlock](app:settings/behavior/beh.greet) | When you come back after a few minutes away, she glances at you; after more than 10 minutes away, she says hello. In a seat she looks up at you and waves | On |
| [Mood Changes](app:settings/behavior/beh.moods) | Her mood gets better or worse with what happens; see "Her mood" below | On |
| [Expressions Synced with Voice](app:settings/behavior/beh.face) | While she talks, her face follows the mood of what she says | On |
| [Small Face Movements](app:settings/behavior/beh.faceLife) | Her ears follow her expression, and at rest her brows and eyes move slightly now and then. Only some Operators have ears that move. Off, she still blinks and still looks at you | On |
| [Fan-Made Stickers](app:settings/behavior/beh.fanStickers) | Some of the stickers she sends in the chat are fan art drawn by AI; off, she sends only official ones | On |
| [Hair and Clothing Physics](app:settings/behavior/beh.physics) | Hair and clothes swing with her movements | On |
| [Changing Wind](app:settings/behavior/beh.wind) | A very light wind moves her hair and clothes and rises and falls. Off, it always blows the same | On |
| [Enhanced Physics for Dances and Motion Capture](app:settings/behavior/beh.importedPhysics) | When she plays an imported dance, a generated motion or a video motion capture, her clothes and hair are less likely to pass through her body. Her own built-in motions are not affected | On |
| [Clothing Lightness](app:settings/behavior/beh.clothLightness) | How easily her clothes lift in the motions above | 0% |
| [Swing of a Model’s Own Physics](app:settings/behavior/beh.mmdSwing) | How far hair, clothes and body sway on an Operator [imported](../character/import-pack.md) with **Use the Model’s Own Physics**. The two rows above have no effect while the model's own physics is moving. 0% is still, 100% is as the model's author made it | 100% |

**Changing Wind**, **Enhanced Physics** and **Swing of a Model’s Own Physics** need **Hair and Clothing Physics** turned on first, and **Clothing Lightness** needs **Enhanced Physics**. When you change **Expressions Synced with Voice** or **Hair and Clothing Physics**, the Operator loads again once. It is normal for her to disappear for a few seconds.

On a model you imported yourself that does not borrow an Operator's drawing style, **Changing Wind** works only while it uses its own physics, and **Small Face Movements** covers only the slight movements of the eyes. A model imported earlier needs "Rebuild" before the wind moves its hair and clothes.

## She gets tired too

She is lively in the day and sleepy late at night: she yawns, sits more and walks less.

## Her mood

A pat on the head, a gift, a finished card game, your return after a while away or a finished task all lift her mood a little. A failed task makes her a little down, and two in a short time make her sad. Her mood also has a small say in what she does next: when she is lively she walks and stretches more, and when she is sad she sits and drinks tea more. Some Operators also make a motion that fits now and then as they stand, such as a sigh when low or a wave when lively.

What you say counts too. Praise, care, a joke or good news cheer her up a little; criticism or an insult brings her down a little, and an apology helps. Ordinary questions and tasks hardly change anything. You can hear her mood in the way she talks.

What one event does wears off in about an hour, and she goes back to her usual self on her own. To cheer her up sooner, pat her head, say something kind or give her a gift. Every Operator likes other gifts: the more one is to her taste, the happier she gets, and she thanks you for the others too. She is never sad because you do not answer or close a bubble, and she does not talk to you less when she is down.

To make an Operator easier to please, quicker to recover, or show another expression on a head pat, open "How Feelings Show" in her [Persona](app:character/persona); see [Overview, Persona and Voice Panes](../character/profile.en.md). If you do not want these changes, turn off [Mood Changes](app:settings/behavior/beh.moods): she then stays at her usual mood, and speech and touches still bring an expression on the spot. When you turn it on again, she starts from calm.

Each Operator has her own mood. It does not change while she is hidden. After you clear the memory, she is back to her usual self.

## What she remembers of just now

For an hour she remembers that you patted her head, pinched her cheek, dragged her, sprayed water at her, which gift you gave her, that you had her dance or played cards with her. You can ask "Why did you smile just now?" or "Who won the last game?". She usually brings it up only when you ask or talk about it.

None of this goes into her long-term memory. What you did not talk about, she forgets after an hour, when you clear the memory, and when you quit the app.

## Where the other settings are

- What happens when you pat her head, pinch her cheek or click her: [Clicking, head pats and other touches](touch.en.md).
- Sitting on, holding and pushing windows: [Playing with windows](../look/window-play.en.md).
- Which way she faces, full body and upper body: [Full body, upper body and photos](../look/camera.en.md).

## Common questions

**She always stands still**: First check whether Movement Mode is **Stay in Place** and whether Framing is **Upper Body**. If neither, you are most likely typing, watching a video or in a meeting, and she is staying out of your way.

**Her walking around distracts me**: Switch to **Stay in Place**. **Do Not Disturb** only stops her from starting to talk; she still walks.

**She did not greet me when I came back**: Being away for less than two or three minutes does not count. Time with the screen locked or the computer asleep counts as time away.
