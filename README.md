# Murmur

A small, custom Instagram DM client: inbox, threads, and sending text. It's a static site (GitHub Pages) that talks to Instagram through **Meta's official Messaging API**, so you sign in through Meta's own login popup and this page never sees your password.

**Try the UI without setup:** open the site with `?demo` at the end of the URL.

## Requirements (one-time, ~10 minutes)

Meta only gives apps access to DMs for **Professional** Instagram accounts. Personal accounts can't be used.

1. **Instagram app:** Settings → Account type and tools → *Switch to professional account* (Creator or Business; it's free and you can switch back).
2. **Link it to a Facebook Page:** Instagram → Edit profile → Page → connect or create one.
3. **Allow message access:** Instagram → Settings → Messages and story replies → Message controls → *Allow access to messages* → **On**.
4. **Create a Meta app:** go to <https://developers.facebook.com/apps> → *Create app* → type **Business** (or choose the "Manage messaging & content on Instagram" use case).
   - Add the **Facebook Login** (or *Facebook Login for Business*) and **Instagram / Messenger API** products.
   - Facebook Login → Settings: turn on **Login with the JavaScript SDK**. Add your site URL (e.g. `https://<you>.github.io/murmur/`) to **Allowed Domains for the JavaScript SDK** and to **Valid OAuth Redirect URIs**.
   - If you use *Facebook Login for Business*, create a **Configuration** with the permissions below and copy its ID.
5. Open the site, paste the **App ID** (and the configuration ID if you have one), then click **Continue with Facebook**. When asked, pick the Page that's linked to your Instagram account.

You're the app's admin, so it works for you in **Development mode** with no app review.

Permissions requested: `instagram_basic, instagram_manage_messages, pages_show_list, pages_manage_metadata, pages_read_engagement, business_management`.

## Limits set by Instagram (not by this app)

- **24-hour reply window:** apps can only reply within 24 hours of the other person's last message. Older threads show a notice, and sends fail with a clear error.
- Apps can't start a brand-new conversation. The other person has to message you first.
- Only text sending is supported here. Received photos, videos, shares and story replies are displayed.
- New messages are polled every few seconds while the tab is open.

## Privacy

Everything runs in your browser. Access tokens stay in memory only. The App ID, the selected account id and read markers are saved in `localStorage`. There's no server.
