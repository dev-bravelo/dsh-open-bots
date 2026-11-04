# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub: **Security → Report a vulnerability** on
this repository. Do not open a public issue for a security problem.

**Never include a real key,** token or credential file in a report, issue, pull request, log or
screenshot, and never include a real conversation or memory content. If you think a key was
exposed anywhere, revoke it at once with its provider, create a new one, and store it again in
the Harness credential vault.

## How the plugin handles credentials

- **By name:** keys are referenced by name (for example `ELEVENLABS_API_KEY`) and read from the
  DeepSeek Harness credential vault, or the environment, only when a request needs them.
- **Where values never go:** the plugin's files, the bots' memory, logs, session events and the
  interface. A key pasted in the voice settings goes straight to the vault.
- **Live voice:** the interface gets a single-use token created by the Host part from the key
  (valid for 15 minutes, one per connection); the key itself never reaches the interface.
- **Where keys are sent:** only to the service they belong to, over HTTPS. A key is tested only
  on the service it was recognized as.

## What bots and their brains may do

- **A bot** follows the permission the user chose for new conversations and can be narrowed. It
  only goes past it with the user's "yes" on screen.
- **The brain** only searches the web, reads pages, writes notes on its bot's board and saves
  facts to its bot's memory. Every other tool is hidden from it and refused at execution.
- **No secret is saved to memory:** memory refuses any text that looks like a password, key,
  token or card number, and says why.

## Supported versions

Only the latest release receives fixes.
