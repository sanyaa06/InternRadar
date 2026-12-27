const themeColors = [
  'background', 'surface', 'surface-secondary', 'surface-hover',
  'border', 'border-strong', 'text-primary', 'text-secondary', 'text-muted',
  'accent', 'accent-hover', 'accent-soft', 'accent-muted', 'accent-foreground',
  'success', 'success-background', 'warning', 'warning-background', 'error', 'error-background',
];

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./entrypoints/**/*.{html,ts,tsx}', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: Object.fromEntries(themeColors.map(name => [name, `var(--${name})`])),
    },
  },
  plugins: [],
};
