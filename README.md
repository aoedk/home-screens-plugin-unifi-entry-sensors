# UniFi Doors & Windows – a Home Screens plugin

Shows whether your doors and windows are open, using UniFi Entry Sensors (or UP-Sense) from UniFi Protect. You get a large status line ("Everything is closed" / "2 are open") and a list of every door, window and garage door. Open ones are listed first, with how long they have been open. Offline sensors and low batteries are flagged.

The plugin also publishes a shared state that any module can be shown or hidden on. For example, you can add a red warning banner that only appears while something is open.

Translations: English and Danish (dansk). More are welcome, see [Translations](#translations).

## How it works

```
Display ─▶ Home Screens proxy (hub) ─▶ unifi-relay (127.0.0.1:8787) ─▶ UniFi console (https)
```

The Home Screens plugin proxy verifies TLS certificates and therefore refuses the UniFi console's self-signed certificate. The bundled relay solves this without turning verification off: it pins your console's exact certificate by its SHA-256 fingerprint.

The relay stores no API key. It forwards the key only after the certificate has been verified, and it only allows reading the sensor list. It is a single dependency-free Node.js file, run as a hardened systemd service.

## 1. Create an API key in UniFi Protect

In UniFi Protect, open **Settings → Control Plane → Integrations** and create an API key. Copy it right away, because it is only shown once. The menu location can vary slightly between Protect versions.

In Protect, give every Entry Sensor the mount type **Door**, **Window** or **Garage**. The plugin uses the mount type to find contact sensors.

## 2. Install the relay on the hub

The relay must run on the Pi that runs the Home Screens server (the hub).

```bash
# from your computer
scp -r relay pi@<pi-ip>:~/unifi-relay

# on the Pi
cd ~/unifi-relay
chmod +x install-relay.sh
sudo ./install-relay.sh 192.168.1.1      # your UniFi console's IP
```

The script shows the console's certificate and asks before pinning it. It then starts the `unifi-relay` service.

To check that it works, run this with your API key:

```bash
curl -s -H 'X-API-Key: YOUR_KEY' http://127.0.0.1:8787/proxy/protect/integration/v1/sensors
```

You should see a JSON list in which your Entry Sensors have `"isOpened": true/false`.

## 3. Install the plugin

In the Home Screens editor, open **Plugins → Browse → Install from file…** and choose `unifi-entry-sensors-<version>.tar.gz`. Download the latest `.tar.gz` from the [Releases page](https://github.com/aoedk/home-screens-plugin-unifi-entry-sensors/releases/latest).

1. Paste the API key into the plugin's **Secrets**.
2. Drag the **UniFi Doors & Windows** module onto a screen.
3. Optional: under **Installed → Plugin settings**, change the relay URL and the refresh interval (default 5 s).

### Module options

| Option | What it does |
|---|---|
| Title / Show title | Text above the status line |
| Show only open | Hides closed sensors. The status line is always shown |
| Sensor types | Doors, windows, garage doors |
| Hide sensors | Names from Protect to leave out |
| Duration / low battery / compact | Appearance |

## 4. Warn when something is open

These values are published for use under **Conditions** on any module:

| Key | Values |
|---|---|
| `plugin:unifi-entry-sensors:any_open` | `true` / `false` |
| `plugin:unifi-entry-sensors:open_count` | `0`, `1`, `2` … |
| `plugin:unifi-entry-sensors:open_names` | e.g. `Kitchen window, Patio door` |
| `plugin:unifi-entry-sensors:any_offline` | `true` / `false` |
| `plugin:unifi-entry-sensors:status` | `ok` / `open` / `problem` |
| `plugin:unifi-entry-sensors:sensor.<id>` | `open` / `closed` / `offline` / `unknown` (pick by name in the editor) |

Example: add a Text module with a red background and the text `Open: {plugin:unifi-entry-sensors:open_names}`, and give it the condition `any_open = true`. It then shows up only while something is open.

If the status cannot be fetched, the plugin shows "Unknown" and never "Everything is closed". In that case `status` becomes `problem` and the other keys are cleared.

## Troubleshooting

| Message on the display | Cause |
|---|---|
| "Is unifi-relay running on the Pi, and is the API key saved in the plugin?" | The relay is not running (`systemctl status unifi-relay`), or the secret is not saved |
| "UniFi rejected the API key" | The key is wrong or was deleted |
| "…does not match UNIFI_CERT_SHA256…" | The console got a new certificate (e.g. after an update). Run `sudo ./install-relay.sh <ip>` again |
| "No door or window sensors found" | The sensors have no mount type in Protect. Set one, or enable "Include sensors without a mount type" |

Relay logs: `journalctl -u unifi-relay -f`

## Translations

Text on the display comes from `translations/<locale>.json` and follows the language selected in Home Screens. Editor labels (field names, the secret, plugin settings) come from `manifest.json`. Home Screens does not translate those, so they stay in English.

To add a language:

1. Copy `translations/en-US.json` to e.g. `translations/de-DE.json` and translate the values. Keep the keys and the `{placeholders}` unchanged.
2. Add the file to `translations` in `manifest.json`.
3. Run `npm test`. It checks that every key and placeholder is present.

Supported Home Screens locales: `en-US`, `da-DK`, `de-DE`, `es-ES`, `fr-FR`, `nl-NL`, `pt-BR`.

## Development

```bash
npm ci
npm test          # data layer, translations, and the relay against a fake console with a self-signed certificate
npm run build     # dist/bundle.js
npm run dev       # serve for the editor's Developer tab
```

Packaging (the tarball needs one top-level folder):

```bash
npm run build
mkdir -p pkg/unifi-entry-sensors/dist
cp manifest.json pkg/unifi-entry-sensors/
cp -r translations pkg/unifi-entry-sensors/
cp dist/bundle.js pkg/unifi-entry-sensors/dist/
tar -czf unifi-entry-sensors-1.1.0.tar.gz -C pkg unifi-entry-sensors
```

## License

MIT
