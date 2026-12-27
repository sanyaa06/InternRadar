import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifest: {
    name: 'InternRadar',
    description: 'Capture and track startup and internship opportunities.',
    permissions: ['storage', 'sidePanel', 'activeTab', 'scripting'],
    host_permissions: ['https://www.linkedin.com/*', 'https://linkedin.com/*', 'http://127.0.0.1:8000/*'],
    action: { default_title: 'Open InternRadar' },
    side_panel: { default_path: 'sidepanel.html' },
  },
});
