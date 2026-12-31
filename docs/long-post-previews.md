# Long posts in Discord

Discord cuts long posts in the activity embed, the preview every post normally gets. Posts it would
cut also get a component embed, which holds about three times as much text. Discord shows the
component embed when it's valid and the activity embed otherwise. All other posts keep the activity
embed alone.

`src/embed/activityLimits.ts` decides whether a post is long. `src/embed/components.ts` builds the
component embed.

## Discord's limits

Discord documents the component embed's limits and shows previews for at most five links in a
message. The activity embed's limits were measured in its desktop app in December 2026.

| Preview         | Limit                                                |
| --------------- | ---------------------------------------------------- |
| Activity embed  | 1,000 UTF-8 bytes or 20 lines, whichever comes first |
| Component embed | 3,000 bytes of escaped JSON and 40 components        |

In the activity embed, a link counts only as its visible text, and a line break takes 9 bytes.

## What a long post shows

1. The post gets the room first.
2. Its media's alt text comes next.
3. A quote and the post it replies to grow into what's left.

A reply translated together with the post it answers shows both translations first and both originals
under one heading below, like in the activity embed. When the reply's translation leaves too little
room for the originals, each post shows its own original below its translation instead.

A post that still doesn't fit is cut. When the component embed would show less text than the activity
embed, or would have to leave out media it can't show, the page offers only the activity embed.

A component embed holds 10 photos and videos, including an article's cover. A post with more shows
the first 10, because its text matters more than the rest of its media.

The post a reply answers and any translations count at an estimated length at first. Once they're
loaded, the length is checked again, and a reply that fits after all keeps the activity embed. The
activity embed has to load them a second time, so this only happens when there's time for that.

## Known gaps

- **Four or more long posts in one message:** Discord showed no preview for any of them in two
  tests, one with four posts and one with five. The cause is unknown. It isn't the number of
  components, because five small component embeds with 45 components together all showed. Two long
  posts in one message work, and so do three with 2,050 characters of plain text each. Three
  full-size ones weren't tested. A page can't tell how many links a message has, so shorter previews
  for every long post would be the only way around it.
- **Many links in a short post with a long quote:** the links' addresses can take the room the quote
  needs, so the post keeps the activity embed. This takes around ten hashtags in a script such as
  Japanese together with several photos.
- **Short replies to a long post:** the post a reply answers isn't loaded yet when the length is
  checked, so it counts as 300 bytes on one line. A reply can still be cut when that post takes much
  more, such as one in Japanese, one with a translation or a long list.
- **Code blocks in articles:** their formatting marks count as visible text, so an article within a
  few bytes of the limit can get the other preview.
- **A link and its punctuation right at the cut:** when a post is cut exactly after a link and a full
  stop, Discord may treat the full stop and the ellipsis as part of the link.
- **Translations into scripts that take more bytes:** a translation that isn't loaded yet counts at
  the length of its original. A link that asks for Hindi, Russian or Japanese can therefore keep the
  activity embed for a medium-length English post, and the end of the original is cut. Automatic
  translation is always into English, so this only affects links that name such a language.
- **Errors while building the preview only reach the Worker's log:** the post then falls back to the
  activity embed, so a bug here would show up as long posts being cut again.
