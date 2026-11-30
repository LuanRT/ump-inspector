import { store } from './state/store';
import { loadExtensionSettings, subscribeExtensionSettings } from './state/extension-settings';
import { mountPanel, unmountPanel } from './ui/panel';
import { registerCommandHandlers, sendCommand } from './bridge';

let panelObserver: MutationObserver | null = null;
let extensionEnabled = true;

let resolveReady!: () => void;
const settingsReady = new Promise<void>((r) => { resolveReady = r; });

registerCommandHandlers('content', {
  'ump-trace': (payload) => {
    if (extensionEnabled) store.addTrace(payload);
    return true;
  },
  'get-enabled': async () => {
    await settingsReady;
    return extensionEnabled;
  }
});

function applyEnabledState(enabled: boolean): void {
  extensionEnabled = enabled;
  sendCommand('content', 'set-enabled', enabled).catch(() => { /* no-op */ });

  if (!extensionEnabled) {
    store.clearTraces();
    unmountPanel();
    return;
  }

  ensurePanelMounted();
}

/**
 * Watch for the panel being removed (may or may not happen :p)
 */
function watchForPanelRemoval(): void {
  if (panelObserver || !document.body) return;

  panelObserver = new MutationObserver(() => {
    if (!extensionEnabled) return;

    const root = document.getElementById('ump-inspector-root');
    if (!root) mountPanel();
  });
  panelObserver.observe(document.body, { childList: true });
}

function ensurePanelMounted(): void {
  if (!extensionEnabled) return;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      if (!extensionEnabled) return;
      mountPanel();
      watchForPanelRemoval();
    }, { once: true });

    return;
  }

  mountPanel();
  watchForPanelRemoval();
}

async function init(): Promise<void> {
  const settings = await loadExtensionSettings();
  applyEnabledState(settings.enabled);
  resolveReady();

  subscribeExtensionSettings((nextSettings) => {
    store.setState({
      filters: {
        ...store.getState().filters,
        endpoint: nextSettings.endpoint
      },
      sortNewestFirst: nextSettings.sortNewestFirst
    }, /** saveToDb */ false);

    applyEnabledState(nextSettings.enabled);
  });

  document.addEventListener('yt-navigate-finish', () => {
    if (extensionEnabled) {
      mountPanel();
    } else {
      unmountPanel();
    }
  });
}

init();