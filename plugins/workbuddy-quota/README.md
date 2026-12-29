# WorkBuddy Quota

In A.stand, open **Plugins**, select **Import plugin**, and choose this folder or its ZIP. Review the permissions, install, and enable the plugin. Use **WorkBuddy CN · OAuth** or **WorkBuddy AI · OAuth** to authorize in your browser, then select **Refresh quota**.

You can also select a readable desktop `.info` snapshot in **Plugin credentials**. On Windows, look under `%LOCALAPPDATA%/CodeBuddyExtension/Data/Public/auth/` for `workbuddy-desktop.info` or `workbuddy-desktop-ai.info`. The plugin reads the selected snapshot and uses the existing access token until expiry. Select the file again to update the snapshot, or use browser authorization when the desktop client encrypts its token.

The plugin displays the base allowance, extra credits and total when the billing response supplies those pools. Browser authorization stores the access credential with A.stand. It leaves desktop sign-in and refresh tokens untouched.

The OAuth and billing adaptation is distributed under [MIT](LICENSE).
