# Client part

The plugin's UI. The [entry point](../../client.js) draws the "Bots" panel, the bots column in place of the Harness's conversation list ([bots only](../../docs/bots-only.md)) and the bot's photo in the header, and follows the conversation list to show the bot's name, with the response that waits for a change and the local cache ([architecture](../../docs/architecture.md)). In every conversation it also draws the media strip at the end of each turn ([media](../../docs/media.md)).
