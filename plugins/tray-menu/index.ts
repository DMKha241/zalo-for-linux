'use strict';

interface TrayMenuItem {
    label: string;
    click?: () => void;
}

interface TrayMenuOptions {
    locale?: string | null;
    visible?: boolean;
    devModeItems?: TrayMenuItem[];
    onToggleVisibility?: () => void;
    onQuit?: () => void;
}

const dictionary = require('./locale.json').messages as Record<string, { vi: string; en: string }>;
function buildTrayMenuTemplate({
    locale,
    visible,
    devModeItems = [],
    onToggleVisibility,
    onQuit,
}: TrayMenuOptions = {}) {
    const language = locale === 'en' ? 'en' : 'vi';
    const t = (key: string) => dictionary['tray-menu.' + key][language];
    return [
        { label: visible ? t('hide') : t('show'), click: onToggleVisibility },
        ...devModeItems,
        { label: t('quit'), click: onQuit },
    ];
}
module.exports = { buildTrayMenuTemplate };
