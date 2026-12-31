import { createTheme } from '@mui/material/styles';

/** Centralized Material UI theme with light and dark color schemes driven by CSS variables. */
export const theme = createTheme({
  cssVariables: {
    colorSchemeSelector: 'class',
  },
  colorSchemes: {
    light: {
      palette: {
        primary: { main: '#1f5f8b' },
        secondary: { main: '#6b4fa0' },
        background: { default: '#f6f7f9', paper: '#ffffff' },
      },
    },
    dark: {
      palette: {
        primary: { main: '#7cb8e4' },
        secondary: { main: '#b9a2e6' },
        background: { default: '#0f1419', paper: '#161c23' },
      },
    },
  },
  typography: {
    fontFamily:
      'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif',
  },
  shape: {
    borderRadius: 10,
  },
  components: {
    MuiButton: {
      styleOverrides: {
        root: {
          textTransform: 'none',
          fontWeight: 500,
        },
      },
    },
    MuiTabs: {
      styleOverrides: {
        root: {
          minHeight: 40,
        },
      },
    },
    MuiTab: {
      styleOverrides: {
        root: {
          textTransform: 'none',
          fontWeight: 500,
          minHeight: 40,
        },
      },
    },
    MuiChip: {
      styleOverrides: {
        root: {
          fontWeight: 500,
          variants: [
            {
              props: { variant: 'filled', color: 'success' },
              style: {
                backgroundColor: '#e6f4ea',
                color: '#135c2d',
                border: '1px solid #b7dfc2',
                '.dark &': {
                  backgroundColor: 'rgba(74, 222, 128, 0.14)',
                  color: '#86efac',
                  border: '1px solid rgba(74, 222, 128, 0.3)',
                },
              },
            },
            {
              props: { variant: 'filled', color: 'warning' },
              style: {
                backgroundColor: '#fef3c7',
                color: '#7c4a03',
                border: '1px solid #f5d07a',
                '.dark &': {
                  backgroundColor: 'rgba(251, 191, 36, 0.14)',
                  color: '#fcd34d',
                  border: '1px solid rgba(251, 191, 36, 0.3)',
                },
              },
            },
            {
              props: { variant: 'filled', color: 'info' },
              style: {
                backgroundColor: '#e5f1fb',
                color: '#144a75',
                border: '1px solid #b5d4ef',
                '.dark &': {
                  backgroundColor: 'rgba(96, 165, 250, 0.14)',
                  color: '#93c5fd',
                  border: '1px solid rgba(96, 165, 250, 0.3)',
                },
              },
            },
            {
              props: { variant: 'filled', color: 'error' },
              style: {
                backgroundColor: '#fdecec',
                color: '#8c1d18',
                border: '1px solid #f5b8b5',
                '.dark &': {
                  backgroundColor: 'rgba(248, 113, 113, 0.14)',
                  color: '#fca5a5',
                  border: '1px solid rgba(248, 113, 113, 0.3)',
                },
              },
            },
          ],
        },
      },
    },
  },
});
