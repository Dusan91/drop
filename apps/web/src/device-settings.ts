import { useEffect, useState } from "react";
import type { DeviceSettings } from "@drop/contracts";

type Theme = DeviceSettings["theme"];
type Preferences = Pick<DeviceSettings, "theme" | "deviceName">;

let database: Promise<IDBDatabase> | undefined;

function openSettings() {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("drop-device", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("settings");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        database = undefined;
      };
      resolve(db);
    };
  }).catch((error: unknown) => {
    database = undefined;
    throw error;
  });
  return database;
}

function isTheme(value: unknown): value is Theme {
  return value === "system" || value === "dark" || value === "light";
}

export async function updateDeviceSettings(changes: Partial<Preferences> = {}) {
  const db = await openSettings();
  return new Promise<DeviceSettings>((resolve, reject) => {
    const transaction = db.transaction("settings", "readwrite");
    const settings = transaction.objectStore("settings");
    const request = settings.get("device");
    let result: DeviceSettings;
    transaction.oncomplete = () => resolve(result);
    transaction.onabort = () => reject(transaction.error);
    request.onsuccess = () => {
      const current: DeviceSettings | undefined = request.result;
      result = {
        deviceId: current?.deviceId ?? crypto.randomUUID(),
        deviceName: current?.deviceName ?? null,
        theme: isTheme(current?.theme) ? current.theme : "system",
        ...changes
      };
      if (!current || current.theme !== result.theme || current.deviceName !== result.deviceName) {
        settings.put(result, "device");
      }
    };
  });
}

export function useDeviceSettings() {
  const [theme, applyTheme] = useState<Theme>("system");
  const [deviceName, applyDeviceName] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [themeError, setThemeError] = useState("");

  useEffect(() => {
    let live = true;
    void updateDeviceSettings()
      .then((saved) => {
        if (!live) return;
        applyTheme(saved.theme);
        applyDeviceName(saved.deviceName);
      })
      .catch(() => { if (live) setLoadError("Couldn’t load the saved device settings."); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  function setTheme(value: string) {
    if (!isTheme(value)) return;
    applyTheme(value);
    setThemeError("");
    void updateDeviceSettings({ theme: value })
      .then(() => setThemeError(""))
      .catch(() => setThemeError("Couldn’t save the theme for your next visit."));
  }

  async function saveDeviceName(deviceName: string | null) {
    const saved = await updateDeviceSettings({ deviceName });
    applyDeviceName(saved.deviceName);
  }

  return { theme, setTheme, deviceName, saveDeviceName, loading, loadError, themeError };
}
