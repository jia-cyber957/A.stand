# CodeArts Quota

Import this folder or its ZIP through **Plugins**, review the permissions, and enable it. In **Plugin credentials**, save the temporary STS credentials you obtained through your own CodeArts authorization. The slot accepts a JSON object with `access_key_id`, `secret_access_key`, `security_token`, and an optional `expires_at` timestamp and `station` value of `international`. Huawei's camel-case field names are accepted as well.

Select **Refresh quota** to read your package breakdown and any daily trial-token allowance. Replace expired credentials in the same slot. Requests use Huawei SDK-HMAC-SHA256 signatures and leave the desktop client's STS renewal chain untouched.

The CodeArts adaptation is distributed under [MIT](LICENSE).
