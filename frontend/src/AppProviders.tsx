import { useEffect, useMemo, useState } from 'react';
import { ConfigProvider, theme, type ThemeConfig } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import App from './App';

const fontFamily = "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', 'Hiragino Sans GB', 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";

interface AppearancePalette {
  primary: string;
  primaryHover: string;
  primaryActive: string;
  info: string;
  link: string;
  linkHover: string;
  success: string;
  warning: string;
  error: string;
  text: string;
  textSecondary: string;
  textTertiary: string;
  textQuaternary: string;
  textPlaceholder: string;
  bgLayout: string;
  bgContainer: string;
  bgElevated: string;
  border: string;
  borderSecondary: string;
  split: string;
}

// Values mirror the semantic CSS tokens in `index.css`; every text pair was
// checked with the Apple Design Skill contrast script in both appearances.
const lightPalette: AppearancePalette = {
  primary: '#0072ee',
  primaryHover: '#0069dc',
  primaryActive: '#0060cc',
  info: '#0072ee',
  link: '#006bd9',
  linkHover: '#0069dc',
  success: '#1d7a3a',
  warning: '#b25000',
  error: '#d70015',
  text: '#1c1c1e',
  textSecondary: '#636366',
  textTertiary: '#6c6c70',
  textQuaternary: '#6c6c70',
  textPlaceholder: '#6c6c70',
  bgLayout: '#f2f2f7',
  bgContainer: '#ffffff',
  bgElevated: '#ffffff',
  border: '#d1d1d6',
  borderSecondary: '#e5e5ea',
  split: '#e5e5ea',
};

const darkPalette: AppearancePalette = {
  primary: '#0a75e1',
  primaryHover: '#096ed6',
  primaryActive: '#0863c4',
  info: '#5cb0ff',
  link: '#5cb0ff',
  linkHover: '#8acbff',
  success: '#4cd964',
  warning: '#ffb340',
  error: '#ff6961',
  text: '#ffffff',
  textSecondary: '#a6a6ab',
  textTertiary: '#9a9aa0',
  textQuaternary: '#9a9aa0',
  textPlaceholder: '#9a9aa0',
  bgLayout: '#000000',
  bgContainer: '#1c1c1e',
  bgElevated: '#2c2c2e',
  border: '#48484a',
  borderSecondary: '#3a3a3c',
  split: '#3a3a3c',
};

function buildAlgorithm(
  dark: boolean,
  highContrast: boolean,
  palette: AppearancePalette,
): NonNullable<ThemeConfig['algorithm']> {
  const base = dark ? theme.darkAlgorithm : theme.defaultAlgorithm;
  return (seed, mapToken) => {
    const derived = base(seed, mapToken);
    return {
      ...derived,
      colorPrimary: palette.primary,
      colorPrimaryHover: palette.primaryHover,
      colorPrimaryActive: palette.primaryActive,
      colorInfo: palette.info,
      colorLink: palette.link,
      colorLinkHover: palette.linkHover,
      colorError: palette.error,
      colorErrorHover: dark ? (highContrast ? '#ffd0cb' : '#ff8a83') : (highContrast ? '#8f000a' : '#b0000c'),
      colorErrorActive: dark ? (highContrast ? '#ffe3df' : '#ffb4ad') : (highContrast ? '#730007' : '#8f000a'),
      colorSuccess: palette.success,
      colorWarning: palette.warning,
      colorText: palette.text,
      colorTextSecondary: palette.textSecondary,
      colorTextTertiary: palette.textTertiary,
      colorTextQuaternary: palette.textQuaternary,
      colorTextPlaceholder: palette.textPlaceholder,
      colorBgLayout: palette.bgLayout,
      colorBgContainer: palette.bgContainer,
      colorBgElevated: palette.bgElevated,
      colorBorder: palette.border,
      colorBorderSecondary: palette.borderSecondary,
      colorSplit: palette.split,
    };
  };
}

function buildAppTheme(dark: boolean, highContrast: boolean): ThemeConfig {
  const palette: AppearancePalette = { ...(dark ? darkPalette : lightPalette) };
  if (highContrast) {
    palette.text = dark ? '#ffffff' : '#000000';
    palette.textSecondary = dark ? '#f2f2f7' : '#3a3a3c';
    palette.textTertiary = dark ? '#e5e5ea' : '#48484a';
    palette.textQuaternary = palette.textTertiary;
    palette.textPlaceholder = palette.textSecondary;
    palette.link = dark ? '#9ccaff' : '#004b9e';
    palette.linkHover = dark ? '#c2e0ff' : '#005fcc';
    palette.success = dark ? '#7ee787' : '#0f5a26';
    palette.warning = dark ? '#ffd08a' : '#7a3600';
    palette.error = dark ? '#ffb4ad' : '#b0000c';
    palette.border = '#8e8e93';
    palette.borderSecondary = '#8e8e93';
    palette.split = '#8e8e93';
  }

  return {
    algorithm: buildAlgorithm(dark, highContrast, palette),
    token: {
      colorPrimary: palette.primary,
      colorPrimaryHover: palette.primaryHover,
      colorPrimaryActive: palette.primaryActive,
      colorInfo: palette.info,
      colorLink: palette.link,
      colorLinkHover: palette.linkHover,
      colorSuccess: palette.success,
      colorWarning: palette.warning,
      colorError: palette.error,
      colorText: palette.text,
      colorTextSecondary: palette.textSecondary,
      colorTextTertiary: palette.textTertiary,
      colorTextQuaternary: palette.textQuaternary,
      colorTextPlaceholder: palette.textPlaceholder,
      colorBgLayout: palette.bgLayout,
      colorBgContainer: palette.bgContainer,
      colorBgElevated: palette.bgElevated,
      colorBgMask: dark ? 'rgba(0, 0, 0, 0.65)' : 'rgba(0, 0, 0, 0.45)',
      colorBorder: palette.border,
      colorBorderSecondary: palette.borderSecondary,
      colorSplit: palette.split,
      borderRadius: 10,
      borderRadiusLG: 16,
      borderRadiusSM: 8,
      controlHeight: 40,
      controlHeightLG: 48,
      controlHeightSM: 32,
      fontFamily,
      fontSize: 14,
      fontSizeLG: 16,
      fontSizeSM: 13,
      lineWidthFocus: 2,
      boxShadow: dark ? '0 6px 20px rgba(0, 0, 0, 0.45)' : '0 6px 20px rgba(15, 23, 42, 0.10)',
      boxShadowSecondary: dark ? '0 10px 32px rgba(0, 0, 0, 0.6)' : '0 10px 32px rgba(15, 23, 42, 0.14)',
      motionDurationMid: '0.25s',
    },
    components: {
      Layout: {
        headerBg: dark ? '#09131e' : '#0c2239',
        headerHeight: 64,
        headerPadding: '0 24px',
        bodyBg: palette.bgLayout,
        footerBg: 'transparent',
      },
      Menu: {
        darkItemBg: 'transparent',
        darkSubMenuItemBg: 'transparent',
        darkItemColor: 'rgba(255, 255, 255, 0.8)',
        darkItemHoverColor: '#ffffff',
        darkItemHoverBg: 'rgba(255, 255, 255, 0.08)',
        darkItemSelectedColor: '#ffffff',
        darkItemSelectedBg: 'rgba(255, 255, 255, 0.14)',
        horizontalLineHeight: '64px',
        horizontalItemSelectedColor: '#ffffff',
        itemBorderRadius: 10,
        itemMarginInline: 4,
        activeBarBorderWidth: 0,
      },
      Button: {
        fontWeight: 500,
        primaryShadow: 'none',
        defaultShadow: 'none',
        dangerShadow: 'none',
        paddingInline: 16,
      },
      Card: {
        headerBg: 'transparent',
      },
      Tabs: {
        titleFontSize: 14,
        inkBarColor: dark ? '#66b8ff' : '#007aff',
        itemSelectedColor: palette.link,
        itemHoverColor: palette.linkHover,
        horizontalItemGutter: 24,
        horizontalItemPadding: '10px 0',
      },
      Table: {
        headerBg: dark ? '#242426' : '#f7f7fa',
        headerColor: palette.textSecondary,
        headerSortActiveBg: dark ? '#303034' : '#eef5ff',
        headerSortHoverBg: dark ? '#303034' : '#eef5ff',
        rowHoverBg: dark ? '#1b2d45' : '#f0f7ff',
        borderColor: palette.borderSecondary,
        cellPaddingBlockSM: 12,
        cellPaddingInlineSM: 14,
      },
      Input: {
        hoverBorderColor: dark ? '#8acbff' : '#8cc6ff',
        activeBorderColor: dark ? '#66b8ff' : '#007aff',
        activeShadow: dark ? '0 0 0 3px rgba(102, 184, 255, 0.28)' : '0 0 0 3px rgba(0, 122, 255, 0.18)',
      },
      Select: {
        optionSelectedBg: dark ? '#14365c' : '#eaf4ff',
        hoverBorderColor: dark ? '#8acbff' : '#8cc6ff',
        activeBorderColor: dark ? '#66b8ff' : '#007aff',
        activeOutlineColor: dark ? 'rgba(102, 184, 255, 0.28)' : 'rgba(0, 122, 255, 0.18)',
      },
      Modal: {
        titleFontSize: 17,
      },
      Statistic: {
        titleFontSize: 13,
        contentFontSize: 24,
      },
    },
  };
}

function useMediaQuery(query: string): boolean {
  const getMatch = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(query).matches
    : false);
  const [matches, setMatches] = useState(getMatch);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);

  return matches;
}

function AppProviders() {
  const dark = useMediaQuery('(prefers-color-scheme: dark)');
  const highContrast = useMediaQuery('(prefers-contrast: more)');
  const appTheme = useMemo(() => buildAppTheme(dark, highContrast), [dark, highContrast]);

  // Static Ant Design APIs (`message.*`, `Modal.confirm`) render outside the
  // React tree, so keep their holder on the same appearance and locale.
  useEffect(() => {
    ConfigProvider.config({
      theme: appTheme,
      holderRender: (children) => (
        <ConfigProvider locale={zhCN} theme={appTheme}>{children}</ConfigProvider>
      ),
    });
  }, [appTheme]);

  return (
    <ConfigProvider locale={zhCN} theme={appTheme}>
      <App />
    </ConfigProvider>
  );
}

export default AppProviders;
