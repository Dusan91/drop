import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { useDeviceSettings } from "./device-settings";
import { NewDropComposer } from "./DropComposer";
import { DropTimeline } from "./DropTimeline";
import { Favorites } from "./Favorites";
import { Settings } from "./Settings";
import { SyncStatus } from "./SyncPanels";
import { useSync } from "./use-sync";

const routes = {
  "/": {
    title: "Drops",
    heading: "Drop",
    description: "All your notes and files in one place.",
    icon: "drops",
    emptyTitle: "No Drops to show",
    emptyDescription: "Send your first note, link, code snippet, or file.",
  },
  "/favorites": {
    title: "Favorites",
    description: "Keep the Drops you reach for most close at hand.",
    icon: "star",
  },
  "/quick-drop": {
    title: "Quick Drop",
    description: "A place to capture a note or file quickly.",
    icon: "plus",
  },
  "/settings": {
    title: "Settings",
    description: "Make DROP feel at home on this device.",
    icon: "settings",
  },
} satisfies Record<string, Page>;

type IconName = "drops" | "star" | "plus" | "settings" | "search" | "envelope";
type Page = {
  title: string;
  heading?: string;
  description: string;
  icon: IconName;
  emptyTitle?: string;
  emptyDescription?: string;
};

const icons: Record<IconName, string> = {
  drops: "M4 7h16v13H4z M3 4h18v3H3z M10 11h4",
  star: "m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9z",
  plus: "M12 5v14 M5 12h14",
  settings: "M4 7h16 M4 12h16 M4 17h16 M8 5v4 M16 10v4 M10 15v4",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0z M15 15l5 5",
  envelope: "M3 5h18v14H3z M3 6l9 7 9-7",
};

const mobileHomeQuery = "(max-width: 47.99rem)";

function Icon({ name }: { name: IconName }) {
  return (
    <svg
      aria-hidden="true"
      width="22"
      height="22"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={icons[name]} />
    </svg>
  );
}

function panelFor(
  path: string,
): Page & { active: string | null; exact: boolean } {
  for (const [href, page] of Object.entries(routes)) {
    if (path === href) return { ...page, active: href, exact: true };
  }
  if (/^\/folders\/[^/]+$/.test(path)) {
    return {
      title: "Folder",
      description: "Browse Drops in this folder.",
      icon: "drops",
      emptyTitle: "This folder is unavailable.",
      active: "/",
      exact: false,
    };
  }
  if (/^\/drops\/[^/]+$/.test(path)) {
    return {
      title: "Drop",
      description: "View a saved note or file.",
      icon: "drops",
      emptyTitle: "This Drop is unavailable.",
      active: "/",
      exact: false,
    };
  }
  return {
    title: "Page not found",
    description: "Choose a destination from the navigation.",
    icon: "drops",
    active: null,
    exact: false,
  };
}

function currentPath() {
  return location.pathname.replace(/\/$/, "") || "/";
}

export function App() {
  const [path, setPath] = useState(currentPath);
  const [dropSearch, setDropSearch] = useState("");
  const [isMobile, setIsMobile] = useState(
    () => window.matchMedia(mobileHomeQuery).matches,
  );
  const [searchOpen, setSearchOpen] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const sync = useSync();
  const deviceSettings = useDeviceSettings();
  const heading = useRef<HTMLHeadingElement>(null);
  const previousPath = useRef(path);
  const searchButton = useRef<HTMLButtonElement>(null);
  const composerButton = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const composerPanel = useRef<HTMLDivElement>(null);
  const revealFocus = useRef<"search" | "composer" | null>(null);
  const page = panelFor(path);
  const onDropHome = path === "/";
  const searchingDrops = onDropHome && Boolean(dropSearch.trim());
  const showSearch = !isMobile || searchOpen || searchingDrops;
  const showComposer = !isMobile || composerOpen;

  useLayoutEffect(() => {
    const media = window.matchMedia(mobileHomeQuery);

    function onBreakpointChange({ matches }: MediaQueryListEvent) {
      if (onDropHome) {
        const focused = document.activeElement;
        if (matches) {
          if (searchingDrops || focused === searchInput.current) {
            setSearchOpen(true);
          }
          if (composerPanel.current?.contains(focused)) {
            setComposerOpen(true);
          }
        } else if (focused === searchButton.current) {
          revealFocus.current = "search";
        } else if (focused === composerButton.current) {
          revealFocus.current = "composer";
        }
      }
      setIsMobile(matches);
    }

    media.addEventListener("change", onBreakpointChange);
    return () => media.removeEventListener("change", onBreakpointChange);
  }, [onDropHome, searchingDrops]);

  useLayoutEffect(() => {
    const target = revealFocus.current;
    revealFocus.current = null;
    if (!onDropHome) return;
    if (target === "search") searchInput.current?.focus();
    if (target === "composer") composerPanel.current?.querySelector("textarea")?.focus();
  }, [isMobile, onDropHome, showSearch, showComposer]);

  useEffect(() => {
    function onHistoryChange() {
      setPath(currentPath());
    }
    window.addEventListener("popstate", onHistoryChange);
    return () => window.removeEventListener("popstate", onHistoryChange);
  }, []);

  useEffect(() => {
    document.title = `${page.title} · DROP`;
    if (previousPath.current !== path) {
      previousPath.current = path;
      window.scrollTo(0, 0);
      heading.current?.focus({ preventScroll: true });
    }
  }, [page.title, path]);

  function toggleSearch(event: MouseEvent<HTMLButtonElement>) {
    if (showSearch) {
      setDropSearch("");
      event.currentTarget.focus();
    } else {
      revealFocus.current = "search";
    }
    setSearchOpen(!showSearch);
  }

  function toggleComposer(event: MouseEvent<HTMLButtonElement>) {
    if (showComposer) {
      event.currentTarget.focus();
    } else {
      revealFocus.current = "composer";
    }
    setComposerOpen(!showComposer);
  }

  function navigate(event: MouseEvent<HTMLAnchorElement>) {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    const href = event.currentTarget.pathname;
    if (href !== location.pathname || location.search || location.hash) {
      history.pushState(null, "", href);
      setPath(currentPath());
    }
  }

  return (
    <div className={onDropHome ? "shell shell-drop-home" : "shell"}>
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      <div className="shell-sidebar">
        <header className="brand">
          <img src="/icons/drop.svg" alt="" width="36" height="36" />
          <span>DROP</span>
        </header>
        <nav className="primary-nav glass" aria-label="Primary navigation">
          {Object.entries(routes).map(([href, route]) => (
            <a
              key={href}
              href={href}
              onClick={navigate}
              aria-current={
                page.active === href
                  ? page.exact
                    ? "page"
                    : "location"
                  : undefined
              }
            >
              <Icon name={route.icon} />
              <span>{route.title}</span>
            </a>
          ))}
        </nav>
      </div>
      <main id="main-content" tabIndex={-1}>
        <div className={onDropHome ? "main-inner drop-home" : "main-inner"}>
          <header className="page-header">
            <h1 ref={heading} tabIndex={-1}>
              {page.heading ?? page.title}
            </h1>
            {onDropHome && (
              <div className="drop-home-actions" hidden={!isMobile}>
                <button
                  ref={searchButton}
                  type="button"
                  className="settings-button drop-icon-button"
                  aria-label="Find Drop"
                  aria-controls="drop-home-search"
                  aria-expanded={showSearch}
                  onClick={toggleSearch}
                >
                  <Icon name="search" />
                </button>
                <button
                  ref={composerButton}
                  type="button"
                  className="settings-button drop-icon-button"
                  aria-label="New Drop"
                  aria-controls="drop-home-composer"
                  aria-expanded={showComposer}
                  onClick={toggleComposer}
                >
                  <Icon name="envelope" />
                </button>
              </div>
            )}
            <p>{page.description}</p>
          </header>
          <SyncStatus sync={sync} showConnected={page.active === "/settings"} />
          {page.active === "/favorites" && (
            <Favorites sync={sync} navigate={navigate} />
          )}
          {page.active === "/settings" && (
            <Settings
              online={sync.connection !== "offline"}
              {...deviceSettings}
            />
          )}
          {onDropHome && (
            <div
              id="drop-home-search"
              className="settings-field drop-find"
              hidden={!showSearch}
            >
              <input
                ref={searchInput}
                type="search"
                aria-label="Find Drop"
                placeholder="Find Drop"
                value={dropSearch}
                onChange={(event) => {
                  setDropSearch(event.currentTarget.value);
                  if (isMobile) setSearchOpen(true);
                }}
              />
            </div>
          )}
          {page.emptyTitle && (
            <DropTimeline path={path} sync={sync} query={onDropHome ? dropSearch : ""}>
              <section
                className="glass empty-panel"
                aria-labelledby="empty-heading"
              >
                <div className="empty-icon">
                  <Icon name={page.icon} />
                </div>
                <h2 id="empty-heading">{searchingDrops ? "No matching Drops" : page.emptyTitle}</h2>
                {searchingDrops ? <p>Try a different search.</p> :
                  page.emptyDescription && <p>{page.emptyDescription}</p>}
              </section>
            </DropTimeline>
          )}
          <div
            id={onDropHome ? "drop-home-composer" : undefined}
            ref={composerPanel}
            className={onDropHome ? "drop-composer-below" : undefined}
            hidden={onDropHome ? !showComposer : path !== "/quick-drop"}
          >
            <NewDropComposer
              sync={sync}
              deviceName={deviceSettings.deviceName}
            />
          </div>
        </div>
      </main>
    </div>
  );
}
