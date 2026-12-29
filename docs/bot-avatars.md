# Bot avatars: shapes, colours and drawn avatars

How a Bot changes its own look in `.bot/bot.json`: a named colour or hex colour, a built-in object avatar with a material, its own drawing as an `avatarDefinition`, or a picture that keeps moving.

A Bot's `AGENTS.md` names these fields and points here (`threebot_docs` slug `bot-avatars`) for the colour names, object avatar ids and drawing format this Threebot version knows, and for the profile a Bot writes when it creates a helper Bot. Ask a Bot to "look like a fox" or "be a teal rocket" and it edits its own profile; the app picks the change up within a few seconds.

## The fields

All in the Bot's profile, `.bot/bot.json`:

- **`color`**: a named colour (`black`, `white`, `brown`, `red`, `orange`, `amber`, `green`, `teal`, `blue`, `purple`, `pink`, `gray`, `yellow`, `cyan`, `violet`, `magenta`), or any hex colour as `"#rrggbb"` (like `"#3fa7d6"`).
- **`shape`**: a basic shape (`sphere`, `blob`, `squircle`, `sparkle`, `clover`, `flower`, `pebble`, `egg`, `wedge`, `hexagon`, `cloud`, `star`, `heart`, `drop`), or `object:<id>` for an object avatar.
- **`material`**, for an object avatar: `"flat"` (the default), `"fluffy"` or `"glass"`.
- **`avatarDefinition`**: a drawn avatar, only together with `shape` set to `object:<its id>` (see below).
- **`avatarAnimation`**: the Bot's picture as one animated WebP, kept next to the still in `avatarImage` (see below). Optional, and written by the app, not by hand: its value is the `/api/bots/<slug>/avatar/<sha256>.webp` path the gateway mints when a user uploads a GIF or animated WebP with **Keep it moving** on.

## Animated avatars

A Bot's picture can move. In the app, open Details, click the Bot's picture (**Change avatar**) and pick the **Upload** tab. Choose a GIF or an animated WebP, drag the crop square, tick **Keep it moving**, then **Set avatar**. The app cuts the animation to the same square as the still and stores one 512×512 animated WebP as `avatarAnimation`; `avatarImage` keeps the still cut from the same file, and it stays as the fallback.

The animation plays in place of the still wherever the avatar is at least 18px wide. The still shows instead:

- under 18px, such as the face on a chat event, beside a `@mention` or in a menu row;
- when `prefers-reduced-motion` is on;
- for push icons, notification badges and the T3 project favicon, which are always one frame;
- whenever the animation fails to load, or its bytes are missing while the app is offline.

Only a GIF or an animated WebP can keep moving. Uploading a still picture, choosing a shape, an object avatar or a Petdex pet, and **Reset to default** all clear `avatarAnimation`, and so does saving a new picture without one.

An upload is checked before it is kept, and a refusal names the limit it broke: the output is 512×512, at most 100 frames, at most 10 seconds long, at most 2 MB stored. A GIF with a single frame is refused with a hint to turn **Keep it moving** off and use it as a photo.

## Object avatars

Set `shape` to `object:<id>` with one of the built-in ids, for example `object:rocket`, `object:cat` or `object:witch-hat`, and optionally a `material` (`"flat"`, the default, `"fluffy"` or `"glass"`). The built-in ids in this version:

`barbell`, `book`, `brain`, `bull`, `bunny`, `camera`, `cat`, `chat`, `cloud`, `controller`, `ghost`, `lightbulb`, `magnifier`, `mug`, `paint-brush`, `palette`, `rocket`, `shield`, `sprout`, `star`, `watering-can`, `witch-hat`.

## Drawing an avatar

For anything the built-in objects don't cover, the Bot draws its own. Set `shape` to `object:<unique-id>` and add an `avatarDefinition` with exactly these fields:

```json
{
  "shape": "object:fox",
  "avatarDefinition": {
    "version": 1,
    "id": "fox",
    "name": "Fox",
    "body": { "path": "M... Z" },
    "eyes": { "x": 50, "y": 46, "spacing": 15, "scale": 1 }
  }
}
```

Rules for the definition (the same ones the avatar editor gives a model when you ask it to draw):

- **`id`** matches the part after `object:` in `shape`, and is unique to this drawing.
- **`body.path`** is one soft, chunky silhouette in a 0 0 100 100 box, kept within 8..92 and wound clockwise.
- Use only the commands M L H V C S Q T A Z, and keep the path under 1500 characters.
- Put the eyes on the biggest part, with about 36 by 25 units of solid fill around them. In `eyes`, `x` and `y` are the point midway between the eyes, `spacing` the distance between them, and `scale` their size (1 is normal).
- **No other fields.** Anything else fails validation.

A definition that fails validation isn't stored or drawn: the Bot shows the plain ball instead. If a drawn avatar doesn't appear, fix the path (most often a point outside 8..92, an unsupported command, or a path over the length limit) and save again.

## Creating a helper Bot

Bots use subagents or `delegate_task` for short-lived parallel work. A Bot creates a helper Bot only when a job needs a long-lived owner, and says so. It writes `<botsRoot>/<short-slug>/.bot/bot.json` (the Bots folder its `AGENTS.md` names) with:

```json
{
  "name": "...",
  "label": "a few words on its job",
  "shape": "<sphere|blob|squircle|sparkle|clover|flower|pebble|egg|wedge|hexagon|cloud|star|heart|drop>",
  "color": "<a colour name, or #rrggbb>",
  "section": "<the creating Bot's own section, or null>",
  "createdBy": "<the creating Bot's name>",
  "instructions": "its standing role and rules",
  "brief": "its first task"
}
```

- **`section`**: the sidebar section the creating Bot is in, so the helper sits next to it (`null` when it has none). Its `AGENTS.md` gives the exact value.
- **`createdBy`**: the creating Bot's name.
- **`instructions`**: the helper's standing role and rules; **`brief`**: its first task.

The app sets it up within seconds, gives it those instructions, and delivers the brief as its first message.
