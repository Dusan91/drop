import { useState } from "react";
import { deviceNameSchema } from "@drop/contracts";
import type { useDeviceSettings } from "./device-settings";
import { StorageSettings } from "./StorageSettings";

type DeviceSettings = ReturnType<typeof useDeviceSettings>;

function DeviceNameSettings({ deviceName, saveDeviceName, loading }: DeviceSettings) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  const [invalid, setInvalid] = useState(false);
  const value = draft ?? deviceName ?? "";

  async function saveName() {
    const name = deviceNameSchema.safeParse(value.trim() || null);
    if (!name.success) {
      setInvalid(true);
      setStatus("Enter a device name of 255 characters or fewer.");
      return;
    }
    setSaving(true);
    setStatus("Saving device name…");
    try {
      await saveDeviceName(name.data);
      setDraft(null);
      setStatus(name.data === null ? "Device name cleared." : "Device name saved.");
    } catch {
      setStatus("Couldn’t save the device name. Try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="glass settings-panel" aria-labelledby="device-heading">
      <div>
        <h2 id="device-heading">Device</h2>
        <p id="device-description">
          This name is saved in this browser and added to new Drops. Leave it blank to clear it.
        </p>
      </div>
      <form className="settings-field" onSubmit={(event) => {
        event.preventDefault();
        void saveName();
      }}>
        <label htmlFor="device-name">Device name</label>
        <input id="device-name" value={value} disabled={loading} readOnly={saving}
          aria-invalid={invalid} aria-describedby="device-description device-status"
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            setInvalid(false);
            setStatus("");
          }} />
        <button type="submit" disabled={loading || saving}>Save name</button>
      </form>
      <div id="device-status" className="settings-status" role="status">
        {status && <p>{status}</p>}
      </div>
    </section>
  );
}

export function Settings({ online, ...device }: DeviceSettings & { online: boolean }) {
  const { theme, setTheme, loading, loadError, themeError } = device;
  return (
    <div className="settings">
      <section className="glass settings-panel" aria-labelledby="appearance-heading">
        <div>
          <h2 id="appearance-heading">Appearance</h2>
          <p id="theme-description">Your theme applies only in this browser.</p>
        </div>
        <div className="settings-field">
          <label htmlFor="theme">Theme</label>
          <select id="theme" value={theme} disabled={loading} aria-describedby="theme-description"
            onChange={(event) => setTheme(event.currentTarget.value)}>
            <option value="system">System</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </select>
        </div>
        {loadError && <p className="settings-status" role="status">{loadError}</p>}
        {themeError && <p className="settings-status" role="status">{themeError}</p>}
      </section>
      <DeviceNameSettings {...device} />
      <StorageSettings online={online} />
      <section className="glass settings-panel install-panel" aria-labelledby="install-heading">
        <h2 id="install-heading">Install DROP</h2>
        <p>On iPhone or iPad, open Safari’s Share menu and choose <strong>Add to Home Screen</strong>. On Mac, choose <strong>Add to Dock</strong> from Safari’s File menu. In other browsers, look for an install option in the address bar or browser menu.</p>
      </section>
    </div>
  );
}
