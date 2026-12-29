# Doubao Quota Plugin

Reads Doubao subscription & campaign allowance (`window_limit_section`, `enterprise_window_limit_section`, `incentive_quota_section`) from `www.doubao.com/alice/commerce/sale/subscription/quota/summary/`.

Because Doubao CLI 2.38+ encrypts its local session file, configure a `www.doubao.com` Cookie in the encrypted vault on the Plugins page. The A.stand host injects the Cookie directly on HTTPS requests to `www.doubao.com`; the plugin worker never reads plaintext credentials.
