# Android release keystore (persistent APK upgrades)

Tagged releases (`v*`) **fail** if these GitHub Actions secrets are missing. Ephemeral CI keystores are only allowed on non-tag builds.

## Required secrets

| Secret | Purpose |
| :--- | :--- |
| `DUYTAI_KEYSTORE_BASE64` | PKCS12 `.jks` / `.keystore` file, base64-encoded |
| `DUYTAI_KEYSTORE_PASSWORD` | Keystore password |
| `DUYTAI_KEY_ALIAS` | Key alias (default used in docs: `duytai`) |
| `DUYTAI_KEY_PASSWORD` | Key password |

## One-time generate (local)

```bash
PASS="$(openssl rand -hex 16)"
keytool -genkeypair -v \
  -keystore duytai-release.jks -storetype PKCS12 \
  -keyalg RSA -keysize 2048 -validity 10000 \
  -alias duytai \
  -storepass "$PASS" -keypass "$PASS" \
  -dname "CN=DOANDUY Software (Duytai 64-Bit), OU=Mobile Engineering, O=DOANDUY Software, L=Ho Chi Minh, ST=HCM, C=VN"

base64 -w0 duytai-release.jks > duytai-release.jks.b64   # macOS: base64 -i duytai-release.jks -o duytai-release.jks.b64
```

## Upload secrets (repo owner)

```bash
gh secret set DUYTAI_KEYSTORE_BASE64 -R Doanduy09/HyperIDM-Ultra < duytai-release.jks.b64
gh secret set DUYTAI_KEYSTORE_PASSWORD -R Doanduy09/HyperIDM-Ultra -b "$PASS"
gh secret set DUYTAI_KEY_ALIAS -R Doanduy09/HyperIDM-Ultra -b duytai
gh secret set DUYTAI_KEY_PASSWORD -R Doanduy09/HyperIDM-Ultra -b "$PASS"
```

Keep `duytai-release.jks` offline in a password manager. **Never commit** the keystore or passwords to git.

After secrets exist, every tagged APK is signed with the same key → Play/sideload upgrades succeed.
