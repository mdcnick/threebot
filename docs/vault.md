# Vault: how Bots sign in and use API tokens

Step by step: how a Bot signs in with a saved login, uses an API token without seeing it, and asks for a new password, token or key through the Vault.

The Vault holds your saved logins, API tokens and contact info, shared by all your Bots. You see and edit it in **Settings › Vault**. Bots use it through the `vault_*` tools on the gateway's `bot` MCP server, always passing their main thread id. The rules every Bot follows are in its `AGENTS.md`; this guide is the full walkthrough behind them.

## The rules

- Passwords, tokens and keys go only through the Vault. A Bot never asks for one in chat, never writes one into memory, files, open tasks or messages, and never keeps one only in T3's secret store.
- A Bot never reads a website password: not from files, environment variables, the vault file or its key, the page (it never reads a password field back), or screenshots.
- A login fills only on its saved website and that site's subdomains. A fill refused for another domain means the page may be a lookalike: the Bot stops and asks you whether it's the same service, and doesn't work around it.
- If you decline to give a secret, the Bot doesn't ask again in chat or any other way; it says what is blocked and carries on without it.

## Signing in to a website

1. Call `vault_list`. It shows each login's id, website, username, hints (when to use it) and whether it's an API token, never the secret.
2. Open the site's sign-in page in the Bot's browser tab.
3. Type the username, or call `vault_fill_username` with the login id.
4. Click into the password field itself. Never fill into a search box, chat box or any field that isn't the site's password field.
5. Call `vault_fill_password` with the login id. The gateway types the password into the focused field; the Bot only gets "filled".
6. Submit, and take a fresh snapshot of the page.

Single sign-on, 2FA codes, passkeys and CAPTCHAs still need you: the Bot leaves its tab on that page and asks you to **Take over**.

## Using an API token

For a login saved with `apiToken: true`:

1. Call `vault_secret_file` with the login id. It returns the path of a file holding the token.
2. Read that file inside the command that needs it, for example:

   ```sh
   TOKEN="$(cat <file>)" && curl -H "Authorization: Bearer $TOKEN" https://api.example.com/…
   ```

3. Never print the token. The file is deleted after an hour, so call `vault_secret_file` again whenever the token is needed, and remember the login id (not the file's path).

## Generating a password for a new website account

In **Settings › Vault › New item › Login**, enter one HTTPS website and a username. Leave the password blank and choose **Generate password**. Adjust the length (12–64 characters) or clear **Allowed symbols** for letters and digits only. Choose **Generate and save** (**Save** on mobile). This creates the login in Vault. You still need to register on the website.

If you authorize a Bot to create an account, it checks `vault_list` and any pending registration first. For a new login it can call `vault_generate_login` with the signup site's HTTPS origin and username. The default is 20 characters with uppercase letters, lowercase letters, digits and punctuation. For site-specific rules, set `length` and `symbols` (allowed ASCII punctuation, or an empty string for none).

The gateway generates the password and saves it encrypted. The Bot gets the login id and site, then uses `vault_fill_password` for each password field and checks the registration result separately. No secret card is needed. A matching site and username, including a saved website alias, stops generation. If the response is lost, check Vault before continuing. A saved login alone does not prove registration succeeded.

## Asking for a new password, token or key

When nothing saved fits, the Bot saves a new login. This is the only way it asks for a secret:

1. **Username or email.** It isn't secret: the Bot asks for it in chat, or in the same card as the secret (step 2).
2. **Ask with T3's `request_secret`**, with `delivery: "file"`, a label like "Home Assistant access token" or "GitHub password", and a reason that says where to get it.
   - If the value comes from a sign-in or settings page and the tool takes a `url`, the Bot puts that page there; the card shows it as a button.
   - If the tool takes `fields`, the Bot can ask for the username or email in the same card: one field with `secret: false` for it, and one for the password, token or key. It returns `files` by field name.
   - You get a secure card in the app and in T3 Code.
3. **Save it right away** with `vault_save_login`: the website, the secret's file, the username, a short title and hints, and `apiToken: true` for API tokens and keys (false for website passwords). With `fields`, the Bot reads the username from its own file (it isn't secret), then deletes that file. It never reads the secret's file itself. It gets back a loginId and fills or uses the login from there.

### If you paste a secret into chat

The Bot doesn't ask again. It calls `request_secret` with `value` set to exactly what you pasted and `delivery: "file"` (no card is shown), saves the file it returns with `vault_save_login` as in step 3, and suggests you change the secret if it was sensitive. It never repeats it in a reply.

## Contact info

Names, emails, phone numbers and addresses in the Vault are there for Bots to type into forms. When a Bot needs details that aren't saved, it asks in chat, then saves them with `vault_save_contact`.

## Pulling logins from 1Password (optional)

Off until you connect an account, and it makes no network call until you press **List vaults** or **Pull**. **Settings › Vault › New item › Pull from 1Password…** reads one vault through 1Password's own `op` command-line tool ([install it first](https://developer.1password.com/docs/cli/get-started/)) using a service-account token you paste in. Threebot then stores the logins in this Vault, like any other login.

It is a read, not a live connection: nothing is written back to 1Password, no Bot ever contacts 1Password, and filling a password still comes from `vault.enc`. Service accounts can't read Personal, Private or Employee vaults, so connect a vault made for this.

What a pull does:

- Saves `Login`, `Password` and `API Credential` items as Vault logins (title, every URL in the item with the primary one first, username, password, notes as hints). Notes, cards, documents and other categories are counted and skipped.
- Matches an item already saved for the same site and username, updating its password, websites and hints. A password cleared in 1Password clears here too, so what you see in 1Password is what a Bot types.
- Leaves **Bots can read this** off on every item, API credentials included. An API credential becomes readable only if you turn that on for it in the Vault afterwards.
- Never deletes anything: an item you remove in 1Password stays in the Vault until you remove it here. Deleting the token (**Disconnect**) keeps the logins it pulled.

The token is a credential: it lives in the same encrypted `vault.enc` as the logins, is never shown again in the app, never appears in `vault_list`, a CSV export or a Bot's context, and is passed to `op` through its environment rather than its arguments. Disconnecting wipes it.

A pull reads the vault item by item, and a service account has hourly and daily read limits, so pull when you need to rather than on a schedule. Threebot runs one pull at a time. See [PRIVACY.md](../PRIVACY.md#1password-vault-source-opt-in) for what leaves this machine.

## New accounts in Apple Passwords (optional)

Turn on **Collect new accounts for Apple Passwords** in **Settings › Vault**. From then on, each new login joins a waiting list, whether a Bot generated it, a Bot saved it from a secret card or you added it. Logins you already had, CSV imports and 1Password pulls don't join.

To move them over, choose **Download**, then in Apple Passwords choose **File › Import Passwords from File** (available in the Passwords app on macOS). Choose **I imported them** to clear the list, and delete the file: it holds those passwords in plain text. Anything saved in the meantime keeps waiting. API tokens and logins without a website, username or password are listed with the reason they can't be imported.

Nothing comes back from Apple Passwords. Apple offers apps no way to save a password there directly, so the import stays manual. It also doesn't replace entries you already have, so change an existing password in Apple Passwords yourself.
