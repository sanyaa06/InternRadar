/** @type {import('tailwindcss').Config} */
export default {
  content: ['./entrypoints/**/*.{html,ts,tsx}', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        ink: '#0b0d0c',
        panel: '#111411',
        line: '#252a26',
        lime: '#b9d96b',
        muted: '#98a099',
      },
    },
  },
  plugins: [],
};
