export type AppearanceMode = 'dark' | 'light';

export interface SovrelPalette {
  canvas: string;
  canvasMuted: string;
  surface: string;
  surfaceRaised: string;
  surfacePressed: string;
  surfaceSelected: string;
  border: string;
  borderStrong: string;
  text: string;
  textSecondary: string;
  muted: string;
  faint: string;
  accent: string;
  accentStrong: string;
  accentText: string;
  accentSoft: string;
  cyan: string;
  cyanSoft: string;
  userBubble: string;
  success: string;
  successSoft: string;
  warning: string;
  warningSoft: string;
  danger: string;
  dangerSoft: string;
  info: string;
  infoSoft: string;
  inverseText: string;
  scrim: string;
  shadow: string;
  focus: string;
  codeSurface: string;
  codeText: string;
}

export const palettes: Readonly<Record<AppearanceMode, SovrelPalette>> = {
  dark: {
    canvas: '#0D1117',
    canvasMuted: '#101720',
    surface: '#141C27',
    surfaceRaised: '#1A2432',
    surfacePressed: '#212E40',
    surfaceSelected: '#18304B',
    border: '#2A3749',
    borderStrong: '#3A4B63',
    text: '#F3F6FA',
    textSecondary: '#C5CEDB',
    muted: '#98A4B5',
    faint: '#7F8B9D',
    accent: '#2E73C8',
    accentStrong: '#1F6FD0',
    accentText: '#7DBAFF',
    accentSoft: 'rgba(75, 155, 240, 0.16)',
    cyan: '#4CD4F0',
    cyanSoft: 'rgba(76, 212, 240, 0.14)',
    userBubble: '#1D2A3D',
    success: '#8FD19A',
    successSoft: 'rgba(68, 165, 102, 0.16)',
    warning: '#E0BD7B',
    warningSoft: 'rgba(216, 178, 106, 0.15)',
    danger: '#F08B93',
    dangerSoft: 'rgba(224, 108, 117, 0.15)',
    info: '#7DBAFF',
    infoSoft: 'rgba(75, 155, 240, 0.14)',
    inverseText: '#FFFFFF',
    scrim: 'rgba(4, 7, 12, 0.68)',
    shadow: 'rgba(0, 0, 0, 0.42)',
    focus: '#7DBAFF',
    codeSurface: '#0B1119',
    codeText: '#D7E2F1',
  },
  light: {
    canvas: '#F6F8FB',
    canvasMuted: '#EDF2F8',
    surface: '#FFFFFF',
    surfaceRaised: '#FFFFFF',
    surfacePressed: '#E7EDF5',
    surfaceSelected: '#E4F0FD',
    border: '#D5DEEA',
    borderStrong: '#B4C1D2',
    text: '#141923',
    textSecondary: '#354152',
    muted: '#516074',
    faint: '#677588',
    accent: '#1F6FD0',
    accentStrong: '#1F6FD0',
    accentText: '#155CAE',
    accentSoft: 'rgba(31, 111, 208, 0.10)',
    cyan: '#0787A5',
    cyanSoft: 'rgba(8, 145, 178, 0.10)',
    userBubble: '#E9F2FD',
    success: '#247241',
    successSoft: 'rgba(36, 114, 65, 0.10)',
    warning: '#885B0E',
    warningSoft: 'rgba(176, 122, 28, 0.11)',
    danger: '#AE2833',
    dangerSoft: 'rgba(192, 57, 63, 0.10)',
    info: '#155CAE',
    infoSoft: 'rgba(31, 111, 208, 0.10)',
    inverseText: '#FFFFFF',
    scrim: 'rgba(13, 17, 23, 0.46)',
    shadow: 'rgba(20, 25, 35, 0.18)',
    focus: '#1F6FD0',
    codeSurface: '#F0F3F8',
    codeText: '#243044',
  },
} as const;

export const spacing = {
  xxs: 2,
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 24,
  xxxl: 32,
} as const;

export const radius = {
  sm: 5,
  card: 8,
  control: 8,
  sheet: 18,
  pill: 999,
} as const;

export const touchTarget = 48;
export const minimumTouchTarget = 44;

export const typeScale = {
  caption: 12,
  label: 13,
  bodySmall: 14,
  body: 16,
  title: 20,
  hero: 28,
  mono: 13,
} as const;

export const layout = {
  contentMaxWidth: 720,
  hairline: 1,
  compactAction: 36,
} as const;
