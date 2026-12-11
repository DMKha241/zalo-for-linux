// Small early script: register the Zalo settings-menu slot immediately, but
// load the 47 KB panel implementation only when the user opens Settings.
type Dynamic = any;

(function () {
    'use strict';
    if (window.__zaloAdvancedMenuCoreInstalled) return;
    window.__zaloAdvancedMenuCoreInstalled = true;
    window.__zaloAdvancedMenuInstalled = true;

    const messages = window.__zaloAdvancedSettingsMessages || {};
    const locale = (window.ZaloLanguage && window.ZaloLanguage.getLocale()) || 'vi';
    const title = (() => {
        const entry = messages['advanced-settings.menu.open'];
        return (entry && entry[locale]) || 'Advanced Settings';
    })();

    function requestPanel(): void {
        if (window.__zaloAdvancedPanelRequested) return;
        window.__zaloAdvancedPanelRequested = true;
        const previous = document.title;
        document.title = 'LINUX_ADVANCED_SETTINGS_LOAD_PANEL';
        setTimeout(() => {
            if (document.title === 'LINUX_ADVANCED_SETTINGS_LOAD_PANEL') document.title = previous;
        }, 100);
    }

    function PanelLoader(props: Dynamic) {
        const React = props.React;
        const [ready, setReady] = React.useState(Boolean(window.__zaloAdvancedPanelReady));
        React.useEffect(() => {
            if (ready) return;
            const onReady = () => setReady(true);
            window.addEventListener('zalo-advanced-panel-ready', onReady);
            requestPanel();
            return () => window.removeEventListener('zalo-advanced-panel-ready', onReady);
        }, [ready]);
        if (ready && window.__zaloAdvancedRenderPanel)
            return window.__zaloAdvancedRenderPanel(React);
        return React.createElement('div', {
            className: 'setting-section-content__description',
            'data-translate-inner': title,
        });
    }

    function registerSlot(): boolean {
        const registry = window.ZaloPluginRegistry;
        if (!registry || typeof registry.registerSlot !== 'function') return false;
        if (window.__zaloAdvancedSettingsRegistered) return true;
        window.__zaloAdvancedSettingsRegistered = registry.registerSlot('settings-menu', {
            id: 'advanced-settings',
            title,
            icon: 'Setting_24_Line',
            render: (React: Dynamic) => React.createElement(PanelLoader, { React }),
        });
        return window.__zaloAdvancedSettingsRegistered;
    }

    registerSlot();
    window.addEventListener('zalo-plugin-registry:ready', registerSlot);
    // Avoid a full-subtree MutationObserver on the login page; a few cheap
    // retries cover registries that appear without the ready event.
    if (!window.__zaloAdvancedSettingsRegistered) {
        for (const delay of [300, 1000, 3000]) {
            setTimeout(() => {
                if (registerSlot()) return;
            }, delay);
        }
    }
})();
