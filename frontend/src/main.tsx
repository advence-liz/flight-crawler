import React from 'react';
import ReactDOM from 'react-dom/client';
import { HashRouter } from 'react-router-dom';
import { ConfigProvider, message, theme, type ThemeConfig } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import App from './App';
import './index.css';

// Keep toasts below the 64px sticky header instead of covering navigation.
message.config({ top: 76 });

const fontFamily = "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', 'Hiragino Sans GB', 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";

// Apple HIG–aligned light theme: system type, grouped canvas, softened labels,
// 44px touch controls on mobile, restrained shadows. Values checked in `index.css`.
const appTheme: ThemeConfig = {
  algorithm: theme.defaultAlgorithm,
  token: {
    colorPrimary: '#0071ec',
    colorInfo: '#0071ec',
    colorLink: '#0062ce',
    colorLinkHover: '#0071ec',
    colorSuccess: '#1d7a3a',
    colorWarning: '#b25000',
    colorError: '#d70015',
    colorText: '#1c1c1e',
    colorTextSecondary: '#636366',
    colorTextTertiary: '#6c6c70',
    colorTextQuaternary: '#8e8e93',
    colorTextPlaceholder: '#6c6c70',
    colorBgLayout: '#f2f2f7',
    colorBgContainer: '#ffffff',
    colorBgElevated: '#ffffff',
    colorBorder: '#d1d1d6',
    colorBorderSecondary: '#e5e5ea',
    colorSplit: '#e5e5ea',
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
    boxShadow: '0 6px 20px rgba(15, 23, 42, 0.10)',
    boxShadowSecondary: '0 10px 32px rgba(15, 23, 42, 0.14)',
    motionDurationMid: '0.25s',
  },
  components: {
    Layout: {
      headerBg: '#0c2239',
      headerHeight: 64,
      headerPadding: '0 24px',
      bodyBg: '#f2f2f7',
      footerBg: 'transparent',
    },
    Menu: {
      darkItemBg: 'transparent',
      darkSubMenuItemBg: 'transparent',
      darkItemColor: 'rgba(255, 255, 255, 0.76)',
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
      inkBarColor: '#0071ec',
      itemSelectedColor: '#0062ce',
      itemHoverColor: '#0071ec',
      horizontalItemGutter: 24,
      horizontalItemPadding: '10px 0',
    },
    Table: {
      headerBg: '#f7f7fa',
      headerColor: '#636366',
      headerSortActiveBg: '#eef1f6',
      headerSortHoverBg: '#eef1f6',
      rowHoverBg: '#f5f8ff',
      borderColor: '#e5e5ea',
      cellPaddingBlockSM: 12,
      cellPaddingInlineSM: 14,
    },
    Input: {
      hoverBorderColor: '#8fbcf5',
      activeBorderColor: '#0071ec',
      activeShadow: '0 0 0 3px rgba(0, 113, 236, 0.16)',
    },
    Select: {
      optionSelectedBg: '#eef5ff',
      hoverBorderColor: '#8fbcf5',
      activeBorderColor: '#0071ec',
      activeOutlineColor: 'rgba(0, 113, 236, 0.16)',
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

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <HashRouter>
      <ConfigProvider locale={zhCN} theme={appTheme}>
        <App />
      </ConfigProvider>
    </HashRouter>
  </React.StrictMode>
);
