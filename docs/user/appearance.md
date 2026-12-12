# Appearance and themes

On web and desktop, open **Settings → Appearance** to choose a theme and follow the system
appearance or stay in light or dark mode. To use different themes for light and dark mode, select
the corresponding preview within each theme. Appearance preferences are saved separately on each
device or browser.

Workshop starts in the **Alstead** theme, following the system appearance; choose **Workshop
Classic** for the earlier colours. On web and desktop the default fonts are IBM Plex Sans and IBM
Plex Mono in every theme, and they ship with Workshop, so nothing is downloaded. To go back to your
system font, enter `system-ui` as the font under **Settings → Appearance**. A theme or font you pick
always wins.

On web and desktop, use **Change theme** in the command palette to select a theme without leaving chat.
Press **Cmd+Option+A** on macOS or **Ctrl+Alt+A** on Windows/Linux to open the theme picker directly.
Use **Change appearance** in the command palette to choose System, Light, or Dark independently of
the theme. **Cmd+Option+Shift+A** on macOS or **Ctrl+Alt+Shift+A** on Windows/Linux cycles through
those modes. Customize these shortcuts under **Settings → Keybindings**.

On mobile, open **Settings → Appearance**. Mobile has its own themes and text,
code, and terminal preferences. It does not follow computer themes or defaults.

On Android 12 or newer, choose the **Material You** theme in Appearance to use colors from
your wallpaper. Selecting another theme replaces those colors. Like other themes, Material You
can be selected separately for light and dark appearances.
Android uses **Material You Layout** by default unless you have turned it off in Appearance.
It changes shapes, spacing, and controls independently
of the selected theme.

## Background photo

On web and desktop, **Settings → Appearance → Background** puts a photo behind Workshop: the same
collection as the Alstead desk, plus **Midnight** and a photo of your own. The sidebar and the
main panel turn to frosted glass and float over it. **Background dim** darkens the photo and
**Panel opacity** sets how much of it shows through the panels. At low values the photo comes
through clearly while labels and buttons keep their contrast. Choose **None** to go back to the
plain surfaces.

The photos ship with the app, so nothing is downloaded. A photo you upload stays in that browser
or desktop app and isn't copied to other devices. If your system asks apps to reduce transparency,
the panels stay solid. Mobile doesn't show background photos.

## Composer context

Git-backed projects show branch and worktree controls below the composer while you create a thread.
The controls retreat as the composer docks after you send the first message.

Turn on **Composer context** to keep those controls visible after the thread starts. This preference
applies to the web and desktop clients.

## Motion

The main sidebar, right panel, and terminal drawer open and close immediately by default. Move the
**Panel animations** slider above 0 ms to add motion, up to 400 ms, unless reduced motion is enabled
in your operating system. Moving between threads always snaps to the selected thread's panel state
without replaying its transitions.

## Custom themes

On web and desktop, choose **Create theme** to adjust a palette, or import an Alstead Workshop or VS Code
theme. The theme editor's color picker lets you select an area of the app to find the color to
change. Export your theme as JSON to share it. A custom theme saved under the ID of a theme that is
now built in, such as an Alstead theme imported before Alstead became the default, moves to a new
ID (`alstead-custom`) and appears as "Alstead (imported)".

## Computer themes

Computer themes and defaults come from the server serving your web app or the desktop app's
own computer. Additional connections do not use them.

Select a published theme in **Settings → Appearance** to follow its palette as the server updates
it. **Duplicate** makes an independent copy you can edit. A saved custom theme with the same ID
takes precedence. If the server stops publishing the selected theme, Workshop falls back to the
Alstead theme.

Run this on the server to set a default and switch connected clients to it:

```bash
alstead theme set nightfall
```

Clients that are offline apply it when they reconnect. Each client applies the setting once;
choosing another theme afterward sticks until the next `alstead theme set`. Run the command again to
reapply it, even if the name is unchanged.

`alstead theme clear` removes the default without changing anyone's current theme. `alstead theme show` lists
the default and published themes.

### Publish a theme

Save a theme exported from Workshop into `~/.alstead/workshop/userdata/themes/` on the server, or the `themes`
directory under your custom state directory. The filename supplies the theme ID: `nightfall.json`
can be selected with `alstead theme set nightfall`. Keep the filename stable when updating its colors.
Do not use `system`, `light`, `dark`, or a built-in theme's ID. A file that already has a built-in
theme's ID, such as `alstead.json` from before Alstead was built in, is published as `alstead-custom`
and the file is left as it is.

For an integration that generates a palette, this shorter format also works:

```json
{
  "name": "Nightfall",
  "appearance": "dark",
  "canvas": "#1a1b26",
  "accent": "#7aa2f7",
  "colors": {
    "terminalSelection": "#292e42",
    "error": "#f7768e"
  }
}
```

Set `appearance` to `light` or `dark` and supply hex colors for `canvas` and `accent`. Workshop
generates the rest. The optional `colors` overrides use the names in the theme editor's advanced
view.

Write updates to a temporary file and rename it into place so clients never read a partial theme.
Invalid files are not published.
