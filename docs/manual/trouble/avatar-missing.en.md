---
id: avatar-missing
group: trouble
title: The Operator Doesn’t Appear
order: 4
target: {"page":"character","pane":"manage"}
related: hide, import-pack, click-through, copy-diagnostics
---

When you cannot see her on the desktop, try these from the top down until she appears.

1. **She is hidden**: press {key:hk_hide}, or left-click the app icon in the menu bar (on Windows, at the bottom right of the taskbar) and click “Show” on her card. On a Mac, she hides while you record or share the screen or are in a meeting app’s call, and comes back by herself when it ends.
2. **She is off the screen**: right-click the app icon and choose “Reset Operator Position”.
3. **She is not running properly**: right-click the app icon and choose “Restart Background Service and Operator”.
4. **No Operator is installed yet**: open [Operator › Manage Operators](app:character/manage) and click “Import…”.

## See what the Operator page says

Open the [Operator](app:character) page. The view in the middle says why:

| It says | What to do |
| --- | --- |
| No Operator: pick one or re-import | [Import an Operator Pack](../character/import-pack.en.md) |
| The Operator is hidden; live preview is paused | Click “Show Operator” |
| The Operator view isn’t running; retrying in N s | Wait for it to try again by itself, or click “Restart Operator View” |
| The Operator view isn’t running; live preview is paused | Click “Restart Operator View” |
| The Operator Pack is damaged; re-import it to fix it | In “Manage Operators”, click “Re-import” |
| The Operator Pack is for another version of the app | [Import the pack made for this version](../character/import-pack.en.md), or click “Rebuild” in “Manage Operators” |

## You get the notification “Operator Failed to Load”

Click it to open the Operator page, which gives the reason.

| Reason | What to do |
| --- | --- |
| This computer’s graphics card can’t run the Operator view right now | Update the graphics driver, then open the app again |
| The Operator view didn’t finish starting in time | Click “Restart Operator View” |
| This process keeps crashing; it now tries again by itself every so often | The app tries again by itself every minute. If it never recovers, open the app again |
| The Operator connection channel is in use by another process | Two copies of the app are open on this computer. Quit the other one |

## You can see her, but cannot click her

When click-through is on, clicks pass through her. Press {key:hk_pass} to turn it off.

If it still does not work, [copy the diagnostics](copy-diagnostics.en.md) and ask for help. When only this one Operator does not appear, the Operator Pack is most likely the problem. Try another Operator first. For all error descriptions, see [Troubleshooting by component](../../troubleshooting.en.md#troubleshooting-by-component).
