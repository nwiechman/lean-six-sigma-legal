# Lean Six Sigma Toolbox legal and provider setup

Public legal documents and server kits for the Lean Six Sigma Toolbox Android
app. You do not need collaborator access to read or download this repository.
Visitors cannot push changes to it; a fork or pull request is a separate copy
or proposed change, not permission to publish here.

## Legal documents

- [Privacy policy](https://nwiechman.github.io/lean-six-sigma-legal/privacy.html)
- [Terms of use](https://nwiechman.github.io/lean-six-sigma-legal/terms.html)
- [Request data deletion](https://nwiechman.github.io/lean-six-sigma-legal/privacy.html#account-deletion):
  by email, for data the publisher controls, including legacy recovery-account
  information.
- [Restore Pro Unlock](https://nwiechman.github.io/lean-six-sigma-legal/#restore-pro)
  on a new Android phone.

Pro Unlock is a one-time Google Play purchase. On a replacement Android phone,
install the app using the original purchasing Google Play account, then open
**Settings > Pro Unlock** and tap **Restore**. RevenueCat verifies the valid
purchase and activates Pro without another payment or an app account.

## Provider setup

Personal Connection backs up your own work, and Team Workspaces shares work
with others. Both use a database that you or your organization controls. Start
with the
[provider setup guide](https://nwiechman.github.io/lean-six-sigma-legal/provider-setup.html).

- [Supabase](provider_servers/supabase/README.md): the app creates the tables
  with a one-time access token, or you run its complete SQL + RLS script. No
  separate gateway server is needed.
- [Firebase](provider_servers/firebase/README.md): Cloud Function and rules.
- [MySQL](provider_servers/mysql/README.md): HTTPS gateway and private database.
- [Custom HTTPS](provider_servers/custom/README.md): implement the
  [protocol](provider_protocol/README.md).

The current server kits check each team item's permissions, once the matching
kit is deployed. Supabase workspaces from an earlier version have an
[administrator-reviewed upgrade](provider_servers/supabase/TEAM_UPGRADE.md);
for Firebase and MySQL there is no reviewed procedure yet. Release validation
is not complete. The [release status](RELEASE_STATUS.md) lists what changed,
what was tested and what remains.

## Contact

Questions and privacy requests:
[leansixsigmasupport@gmail.com](mailto:leansixsigmasupport@gmail.com)
