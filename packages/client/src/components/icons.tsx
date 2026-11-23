import type { ReactNode, SVGProps } from 'react';

/**
 * Иконки интерфейса — свой небольшой набор вместо библиотеки
 * (новые зависимости — только по согласованию, см. AGENTS.md).
 *
 * Стиль единый: сетка 24×24, контур 1.75, скруглённые концы — как у Tabler
 * Icons (MIT), откуда взята геометрия большинства путей. Новую иконку
 * добавляй сюда же в том же стиле, а не рисуй SVG в компоненте.
 *
 * Иконки декоративные (`aria-hidden`): смысл всегда несёт текст рядом
 * или `aria-label` на кнопке-обёртке.
 */
export interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'children' | 'stroke'> {
  size?: number | string;
  stroke?: number;
}

function createIcon(paths: ReactNode) {
  return function Icon({ size = 18, stroke = 1.75, ...props }: IconProps) {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={stroke}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
        focusable={false}
        {...props}
      >
        {paths}
      </svg>
    );
  };
}

export const IconUsers = createIcon(
  <>
    <path d="M5 7a4 4 0 1 0 8 0a4 4 0 1 0 -8 0" />
    <path d="M3 21v-2a4 4 0 0 1 4 -4h4a4 4 0 0 1 4 4v2" />
    <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    <path d="M21 21v-2a4 4 0 0 0 -3 -3.85" />
  </>,
);

export const IconDoor = createIcon(
  <>
    <path d="M14 12v.01" />
    <path d="M3 21h18" />
    <path d="M6 21v-16a2 2 0 0 1 2 -2h8a2 2 0 0 1 2 2v16" />
  </>,
);

export const IconFaceId = createIcon(
  <>
    <path d="M4 8v-2a2 2 0 0 1 2 -2h2" />
    <path d="M4 16v2a2 2 0 0 0 2 2h2" />
    <path d="M16 4h2a2 2 0 0 1 2 2v2" />
    <path d="M16 20h2a2 2 0 0 0 2 -2v-2" />
    <path d="M9 10h.01" />
    <path d="M15 10h.01" />
    <path d="M9.5 15a3.5 3.5 0 0 0 5 0" />
  </>,
);

export const IconDeviceTablet = createIcon(
  <>
    <path d="M5 4a1 1 0 0 1 1 -1h12a1 1 0 0 1 1 1v16a1 1 0 0 1 -1 1h-12a1 1 0 0 1 -1 -1v-16z" />
    <path d="M11 17a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" />
  </>,
);

export const IconBriefcase = createIcon(
  <>
    <path d="M3 9a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v9a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2z" />
    <path d="M8 7v-2a2 2 0 0 1 2 -2h4a2 2 0 0 1 2 2v2" />
    <path d="M12 12v.01" />
    <path d="M3 13a20 20 0 0 0 18 0" />
  </>,
);

export const IconSitemap = createIcon(
  <>
    <path d="M3 17a2 2 0 0 1 2 -2h2a2 2 0 0 1 2 2v2a2 2 0 0 1 -2 2h-2a2 2 0 0 1 -2 -2z" />
    <path d="M15 17a2 2 0 0 1 2 -2h2a2 2 0 0 1 2 2v2a2 2 0 0 1 -2 2h-2a2 2 0 0 1 -2 -2z" />
    <path d="M9 5a2 2 0 0 1 2 -2h2a2 2 0 0 1 2 2v2a2 2 0 0 1 -2 2h-2a2 2 0 0 1 -2 -2z" />
    <path d="M6 15v-1a2 2 0 0 1 2 -2h8a2 2 0 0 1 2 2v1" />
    <path d="M12 9v3" />
  </>,
);

export const IconCalendar = createIcon(
  <>
    <path d="M4 7a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2z" />
    <path d="M16 3v4" />
    <path d="M8 3v4" />
    <path d="M4 11h16" />
    <path d="M8 15h2v2h-2z" />
  </>,
);

export const IconShieldCheck = createIcon(
  <>
    <path d="M12 3a12 12 0 0 0 8.5 3a12 12 0 0 1 -8.5 15a12 12 0 0 1 -8.5 -15a12 12 0 0 0 8.5 -3" />
    <path d="M9 12l2 2l4 -4" />
  </>,
);

export const IconHistory = createIcon(
  <>
    <path d="M12 8v4l2 2" />
    <path d="M3.05 11a9 9 0 1 1 .5 4m-.5 5v-5h5" />
  </>,
);

export const IconUserCircle = createIcon(
  <>
    <path d="M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0" />
    <path d="M9 10a3 3 0 1 0 6 0a3 3 0 1 0 -6 0" />
    <path d="M6.168 18.849a4 4 0 0 1 3.832 -2.849h4a4 4 0 0 1 3.834 2.855" />
  </>,
);

export const IconSun = createIcon(
  <>
    <path d="M8 12a4 4 0 1 0 8 0a4 4 0 1 0 -8 0" />
    <path d="M3 12h1m8 -9v1m8 8h1m-9 8v1m-6.4 -15.4l.7 .7m12.1 -.7l-.7 .7m0 11.4l.7 .7m-12.1 -.7l-.7 .7" />
  </>,
);

export const IconMoon = createIcon(
  <path d="M12 3c.132 0 .263 0 .393 0a7.5 7.5 0 0 0 7.92 12.446a9 9 0 1 1 -8.313 -12.454z" />,
);

export const IconContrast = createIcon(
  <>
    <path d="M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0" />
    <path d="M12 17a5 5 0 0 0 0 -10z" fill="currentColor" />
  </>,
);

export const IconLogout = createIcon(
  <>
    <path d="M14 8v-2a2 2 0 0 0 -2 -2h-7a2 2 0 0 0 -2 2v12a2 2 0 0 0 2 2h7a2 2 0 0 0 2 -2v-2" />
    <path d="M9 12h12l-3 -3" />
    <path d="M18 15l3 -3" />
  </>,
);

export const IconDeviceLaptop = createIcon(
  <>
    <path d="M3 19h18" />
    <path d="M5 7a1 1 0 0 1 1 -1h12a1 1 0 0 1 1 1v8a1 1 0 0 1 -1 1h-12a1 1 0 0 1 -1 -1z" />
  </>,
);

export const IconSelector = createIcon(
  <>
    <path d="M8 9l4 -4l4 4" />
    <path d="M16 15l-4 4l-4 -4" />
  </>,
);

export const IconArrowRight = createIcon(
  <>
    <path d="M5 12h14" />
    <path d="M13 18l6 -6" />
    <path d="M13 6l6 6" />
  </>,
);

export const IconArrowLeft = createIcon(
  <>
    <path d="M5 12h14" />
    <path d="M5 12l6 6" />
    <path d="M5 12l6 -6" />
  </>,
);

export const IconWifiOff = createIcon(
  <>
    <path d="M12 18h.01" />
    <path d="M9.172 15.172a4 4 0 0 1 5.656 0" />
    <path d="M6.343 12.343a7.963 7.963 0 0 1 3.864 -2.14m4.163 .155a7.965 7.965 0 0 1 3.287 2" />
    <path d="M3.515 9.515a12 12 0 0 1 3.544 -2.455m3.101 -.92a12 12 0 0 1 10.325 3.374" />
    <path d="M3 3l18 18" />
  </>,
);

export const IconDots = createIcon(
  <>
    <path d="M4 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" />
    <path d="M11 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" />
    <path d="M18 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" />
  </>,
);

export const IconFilter = createIcon(
  <path d="M4 4h16v2.172a2 2 0 0 1 -.586 1.414l-4.414 4.414v7l-6 2v-8.5l-4.48 -4.928a2 2 0 0 1 -.52 -1.345v-2.227z" />,
);

export const IconSearch = createIcon(
  <>
    <path d="M3 10a7 7 0 1 0 14 0a7 7 0 1 0 -14 0" />
    <path d="M21 21l-6 -6" />
  </>,
);

export const IconRefresh = createIcon(
  <>
    <path d="M20 11a8.1 8.1 0 0 0 -15.5 -2m-.5 -4v4h4" />
    <path d="M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4" />
  </>,
);

export const IconChevronUp = createIcon(<path d="M6 15l6 -6l6 6" />);

export const IconAlertTriangle = createIcon(
  <>
    <path d="M12 9v4" />
    <path d="M10.363 3.591l-8.106 13.534a1.914 1.914 0 0 0 1.636 2.871h16.214a1.914 1.914 0 0 0 1.636 -2.87l-8.106 -13.536a1.914 1.914 0 0 0 -3.274 0z" />
    <path d="M12 16h.01" />
  </>,
);

export const IconClock = createIcon(
  <>
    <path d="M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0" />
    <path d="M12 7v5l3 3" />
  </>,
);

export const IconChevronDown = createIcon(<path d="M6 9l6 6l6 -6" />);

/**
 * Знак продукта: импульс в скруглённом квадрате — «рефлекс», мгновенная
 * реакция системы на событие у двери. Плоский, цветом акцента темы (ADR-0040):
 * в тёмной — светлый барвинок с тёмным импульсом, в светлой — глубокий с белым.
 * Тот же рисунок — в public/favicon.svg (там цвет тёмной темы).
 */
export function BrandMark({ size = 32 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden focusable={false}>
      <rect width="32" height="32" rx="9" fill="var(--mantine-color-brand-filled)" />
      <path
        d="M6.5 16.5h4.25l2.25-6 4.5 11.5 2.5-7h5.5"
        fill="none"
        stroke="var(--mantine-color-brand-contrast)"
        strokeWidth="2.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export const IconFolder = createIcon(
  <path d="M5 4h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-11a2 2 0 0 1 2 -2" />,
);

export const IconChevronRight = createIcon(<path d="M9 6l6 6l-6 6" />);

export const IconChevronLeft = createIcon(<path d="M15 6l-6 6l6 6" />);

export const IconGripVertical = createIcon(
  <>
    <path d="M8 5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" />
    <path d="M8 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" />
    <path d="M8 19a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" />
    <path d="M14 5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" />
    <path d="M14 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" />
    <path d="M14 19a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" />
  </>,
);

export const IconArrowBackUp = createIcon(
  <>
    <path d="M9 14l-4 -4l4 -4" />
    <path d="M5 10h11a4 4 0 1 1 0 8h-1" />
  </>,
);

export const IconArrowsMove = createIcon(
  <>
    <path d="M18 9l3 3l-3 3" />
    <path d="M15 12h6" />
    <path d="M6 9l-3 3l3 3" />
    <path d="M3 12h6" />
    <path d="M9 18l3 3l3 -3" />
    <path d="M12 15v6" />
    <path d="M15 6l-3 -3l-3 3" />
    <path d="M12 3v6" />
  </>,
);

export const IconCheck = createIcon(<path d="M5 12l5 5l10 -10" />);

export const IconPlus = createIcon(
  <>
    <path d="M12 5v14" />
    <path d="M5 12h14" />
  </>,
);

export const IconPencil = createIcon(
  <>
    <path d="M4 20h4l10.5 -10.5a2.828 2.828 0 1 0 -4 -4l-10.5 10.5v4" />
    <path d="M13.5 6.5l4 4" />
  </>,
);

export const IconTrash = createIcon(
  <>
    <path d="M4 7h16" />
    <path d="M10 11v6" />
    <path d="M14 11v6" />
    <path d="M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2 -2l1 -12" />
    <path d="M9 7v-3a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v3" />
  </>,
);

export const IconInfoCircle = createIcon(
  <>
    <path d="M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0" />
    <path d="M12 9h.01" />
    <path d="M11 12h1v4h1" />
  </>,
);

export const IconPhone = createIcon(
  <path d="M5 4h4l2 5l-2.5 1.5a11 11 0 0 0 5 5l1.5 -2.5l5 2v4a2 2 0 0 1 -2 2a16 16 0 0 1 -15 -15a2 2 0 0 1 2 -2" />,
);

/** Отклонить вызов и положить трубку (шаг 179). */
export const IconPhoneOff = createIcon(
  <>
    <path d="M3 21l18 -18" />
    <path d="M5.831 14.161a15.946 15.946 0 0 1 -2.831 -8.161a2 2 0 0 1 2 -2h4l2 5l-2.5 1.5c.108 .22 .223 .435 .345 .645m1.751 2.277c.843 .84 1.822 1.544 2.904 2.078l1.5 -2.5l5 2v4a2 2 0 0 1 -2 2a16 16 0 0 1 -10.344 -4.657" />
  </>,
);

/** Клавиатура набора номера домофона (шаг 212). */
export const IconDialpad = createIcon(
  <>
    <path d="M4 3h2a1 1 0 0 1 1 1v2a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1v-2a1 1 0 0 1 1 -1" />
    <path d="M11 3h2a1 1 0 0 1 1 1v2a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1v-2a1 1 0 0 1 1 -1" />
    <path d="M18 3h2a1 1 0 0 1 1 1v2a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1v-2a1 1 0 0 1 1 -1" />
    <path d="M4 10h2a1 1 0 0 1 1 1v2a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1v-2a1 1 0 0 1 1 -1" />
    <path d="M11 10h2a1 1 0 0 1 1 1v2a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1v-2a1 1 0 0 1 1 -1" />
    <path d="M18 10h2a1 1 0 0 1 1 1v2a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1v-2a1 1 0 0 1 1 -1" />
    <path d="M11 17h2a1 1 0 0 1 1 1v2a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1v-2a1 1 0 0 1 1 -1" />
  </>,
);

export const IconIdBadge = createIcon(
  <>
    <path d="M5 6a3 3 0 0 1 3 -3h8a3 3 0 0 1 3 3v12a3 3 0 0 1 -3 3h-8a3 3 0 0 1 -3 -3z" />
    <path d="M10 13a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" />
    <path d="M10 6h4" />
    <path d="M9 18h6" />
  </>,
);

export const IconCreditCard = createIcon(
  <>
    <path d="M3 8a3 3 0 0 1 3 -3h12a3 3 0 0 1 3 3v8a3 3 0 0 1 -3 3h-12a3 3 0 0 1 -3 -3z" />
    <path d="M3 10h18" />
    <path d="M7 15h.01" />
    <path d="M11 15h2" />
  </>,
);

export const IconCar = createIcon(
  <>
    <path d="M5 17a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" />
    <path d="M15 17a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" />
    <path d="M5 17h-2v-6l2 -5h9l4 5h1a2 2 0 0 1 2 2v4h-2m-4 0h-6m-6 -6h15m-6 0v-5" />
  </>,
);

export const IconKey = createIcon(
  <>
    <path d="M16.555 3.843l3.602 3.602a2.877 2.877 0 0 1 0 4.069l-2.643 2.643a2.877 2.877 0 0 1 -4.069 0l-.301 -.301l-6.558 6.558a2 2 0 0 1 -1.239 .578l-.175 .008h-1.172a1 1 0 0 1 -.993 -.883l-.007 -.117v-1.172a2 2 0 0 1 .467 -1.284l.119 -.13l.414 -.414h2v-2h2v-2l2.144 -2.144l-.301 -.301a2.877 2.877 0 0 1 0 -4.069l2.643 -2.643a2.877 2.877 0 0 1 4.069 0z" />
    <path d="M15 9h.01" />
  </>,
);

export const IconCamera = createIcon(
  <>
    <path d="M5 7h1a2 2 0 0 0 2 -2a1 1 0 0 1 1 -1h6a1 1 0 0 1 1 1a2 2 0 0 0 2 2h1a2 2 0 0 1 2 2v9a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-9a2 2 0 0 1 2 -2" />
    <path d="M9 13a3 3 0 1 0 6 0a3 3 0 0 0 -6 0" />
  </>,
);

export const IconNote = createIcon(
  <>
    <path d="M13 20l7 -7" />
    <path d="M13 20v-6a1 1 0 0 1 1 -1h6v-7a2 2 0 0 0 -2 -2h-12a2 2 0 0 0 -2 2v12a2 2 0 0 0 2 2h7" />
  </>,
);

export const IconUser = createIcon(
  <>
    <path d="M8 7a4 4 0 1 0 8 0a4 4 0 0 0 -8 0" />
    <path d="M6 21v-2a4 4 0 0 1 4 -4h4a4 4 0 0 1 4 4v2" />
  </>,
);

export const IconMail = createIcon(
  <>
    <path d="M3 7a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v10a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2z" />
    <path d="M3 7l9 6l9 -6" />
  </>,
);

export const IconTelegram = createIcon(<path d="M15 10l-4 4l6 6l4 -16l-18 7l4 2l2 6l3 -4" />);

/** Бумажный самолёт — раздел «Рассылки» (шаг 161). */
export const IconSend = createIcon(
  <>
    <path d="M10 14l11 -11" />
    <path d="M21 3l-6.5 18a.55 .55 0 0 1 -1 0l-3.5 -7l-7 -3.5a.55 .55 0 0 1 0 -1l18 -6.5" />
  </>,
);

export const IconExternalLink = createIcon(
  <>
    <path d="M12 6h-6a2 2 0 0 0 -2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2 -2v-6" />
    <path d="M11 13l9 -9" />
    <path d="M15 4h5v5" />
  </>,
);

export const IconX = createIcon(
  <>
    <path d="M18 6l-12 12" />
    <path d="M6 6l12 12" />
  </>,
);

/** Развернуть окно на всю сетку. */
export const IconArrowsDiagonal = createIcon(
  <>
    <path d="M16 4l4 0l0 4" />
    <path d="M14 10l6 -6" />
    <path d="M8 20l-4 0l0 -4" />
    <path d="M4 20l6 -6" />
  </>,
);

/** Вернуть окно в сетку. */
export const IconArrowsDiagonalMinimize = createIcon(
  <>
    <path d="M6 10h4v-4" />
    <path d="M4 4l6 6" />
    <path d="M18 14h-4v4" />
    <path d="M14 14l6 6" />
  </>,
);

/** Полноэкранный режим. */
export const IconMaximize = createIcon(
  <>
    <path d="M4 8v-2a2 2 0 0 1 2 -2h2" />
    <path d="M4 16v2a2 2 0 0 0 2 2h2" />
    <path d="M16 4h2a2 2 0 0 1 2 2v2" />
    <path d="M16 20h2a2 2 0 0 0 2 -2v-2" />
  </>,
);

export const IconMinimize = createIcon(
  <>
    <path d="M15 19v-2a2 2 0 0 1 2 -2h2" />
    <path d="M15 5v2a2 2 0 0 0 2 2h2" />
    <path d="M5 15h2a2 2 0 0 1 2 2v2" />
    <path d="M5 9h2a2 2 0 0 0 2 -2v-2" />
  </>,
);

/** Кадра нет. */
export const IconPhotoOff = createIcon(
  <>
    <path d="M15 8h.01" />
    <path d="M7 3h11a3 3 0 0 1 3 3v11m-.856 3.099a2.991 2.991 0 0 1 -2.144 .901h-12a3 3 0 0 1 -3 -3v-12c0 -.845 .349 -1.608 .91 -2.153" />
    <path d="M3 16l5 -5c.928 -.893 2.072 -.893 3 0l5 5" />
    <path d="M16.33 12.338c.574 -.054 1.155 .166 1.67 .662l3 3" />
    <path d="M3 3l18 18" />
  </>,
);

/** Пульт: корпус, большая кнопка и ряд малых. */
export const IconRemote = createIcon(
  <>
    <path d="M7 5a2 2 0 0 1 2 -2h6a2 2 0 0 1 2 2v14a2 2 0 0 1 -2 2h-6a2 2 0 0 1 -2 -2z" />
    <path d="M10 9a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" />
    <path d="M10 14h.01" />
    <path d="M14 14h.01" />
    <path d="M10 17h.01" />
    <path d="M14 17h.01" />
  </>,
);

/** Сеть: прибор на линии (подключение устройства). */
export const IconNetwork = createIcon(
  <>
    <path d="M3 5a1 1 0 0 1 1 -1h16a1 1 0 0 1 1 1v6a1 1 0 0 1 -1 1h-16a1 1 0 0 1 -1 -1z" />
    <path d="M12 12v4" />
    <path d="M5 20h14" />
    <path d="M12 16v4" />
    <path d="M7 8h.01" />
    <path d="M10 8h.01" />
  </>,
);

export const IconSettings = createIcon(
  <>
    <path d="M10.325 4.317c.426 -1.756 2.924 -1.756 3.35 0a1.724 1.724 0 0 0 2.573 1.066c1.543 -.94 3.31 .826 2.37 2.37a1.724 1.724 0 0 0 1.065 2.572c1.756 .426 1.756 2.924 0 3.35a1.724 1.724 0 0 0 -1.066 2.573c.94 1.543 -.826 3.31 -2.37 2.37a1.724 1.724 0 0 0 -2.572 1.065c-.426 1.756 -2.924 1.756 -3.35 0a1.724 1.724 0 0 0 -2.573 -1.066c-1.543 .94 -3.31 -.826 -2.37 -2.37a1.724 1.724 0 0 0 -1.065 -2.572c-1.756 -.426 -1.756 -2.924 0 -3.35a1.724 1.724 0 0 0 1.066 -2.573c-.94 -1.543 .826 -3.31 2.37 -2.37c1 .608 2.296 .07 2.572 -1.065z" />
    <path d="M9 12a3 3 0 1 0 6 0a3 3 0 0 0 -6 0" />
  </>,
);

export const IconMapPin = createIcon(
  <>
    <path d="M9 11a3 3 0 1 0 6 0a3 3 0 0 0 -6 0" />
    <path d="M17.657 16.657l-4.243 4.243a2 2 0 0 1 -2.827 0l-4.244 -4.243a8 8 0 1 1 11.314 0z" />
  </>,
);

export const IconBell = createIcon(
  <>
    <path d="M10 5a2 2 0 1 1 4 0a7 7 0 0 1 4 6v3a4 4 0 0 0 2 3h-16a4 4 0 0 0 2 -3v-3a7 7 0 0 1 4 -6" />
    <path d="M9 17v1a3 3 0 0 0 6 0v-1" />
  </>,
);

export const IconBellOff = createIcon(
  <>
    <path d="M9.346 5.353c.21 -.129 .428 -.246 .654 -.353a2 2 0 1 1 4 0a7 7 0 0 1 4 6v3m-1 3h-13a4 4 0 0 0 2 -3v-3a6.996 6.996 0 0 1 1.273 -3.707" />
    <path d="M9 17v1a3 3 0 0 0 6 0v-1" />
    <path d="M3 3l18 18" />
  </>,
);

/** Процессор: кристалл с выводами (мониторинг сервера). */
export const IconCpu = createIcon(
  <>
    <path d="M5 6a1 1 0 0 1 1 -1h12a1 1 0 0 1 1 1v12a1 1 0 0 1 -1 1h-12a1 1 0 0 1 -1 -1z" />
    <path d="M9 9h6v6h-6z" />
    <path d="M3 10h2" />
    <path d="M3 14h2" />
    <path d="M10 3v2" />
    <path d="M14 3v2" />
    <path d="M21 10h-2" />
    <path d="M21 14h-2" />
    <path d="M14 21v-2" />
    <path d="M10 21v-2" />
  </>,
);

/** Оперативная память: планка с контактами. */
export const IconMemory = createIcon(
  <>
    <path d="M3 7a1 1 0 0 1 1 -1h16a1 1 0 0 1 1 1v8a1 1 0 0 1 -1 1h-16a1 1 0 0 1 -1 -1z" />
    <path d="M7 10v3" />
    <path d="M11 10v3" />
    <path d="M15 10v3" />
    <path d="M6 16v3" />
    <path d="M10 16v3" />
    <path d="M14 16v3" />
    <path d="M18 16v3" />
  </>,
);

/** Диск с данными: SD-карта — на ней сервер у заказчика. */
export const IconSdCard = createIcon(
  <>
    <path d="M7 21h10a2 2 0 0 0 2 -2v-14a2 2 0 0 0 -2 -2h-6.172a2 2 0 0 0 -1.414 .586l-3.828 3.828a2 2 0 0 0 -.586 1.414v10.172a2 2 0 0 0 2 2z" />
    <path d="M13 6v2" />
    <path d="M16 6v2" />
    <path d="M10 7v1" />
  </>,
);

/** Сервер: две стойки. */
export const IconServer = createIcon(
  <>
    <path d="M3 7a3 3 0 0 1 3 -3h12a3 3 0 0 1 3 3v2a3 3 0 0 1 -3 3h-12a3 3 0 0 1 -3 -3z" />
    <path d="M3 15a3 3 0 0 1 3 -3h12a3 3 0 0 1 3 3v2a3 3 0 0 1 -3 3h-12a3 3 0 0 1 -3 -3z" />
    <path d="M7 8v.01" />
    <path d="M7 16v.01" />
  </>,
);

/** Отчёт: лист с загнутым углом и строками (раздел «Отчёты»). */
export const IconReport = createIcon(
  <>
    <path d="M14 3v4a1 1 0 0 0 1 1h4" />
    <path d="M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2z" />
    <path d="M9 9h1" />
    <path d="M9 13h6" />
    <path d="M9 17h6" />
  </>,
);

/** Скачать: стрелка вниз в лоток. */
export const IconDownload = createIcon(
  <>
    <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2" />
    <path d="M7 11l5 5l5 -5" />
    <path d="M12 4l0 12" />
  </>,
);

/** Загрузить файл: стрелка вверх из лотка (проверка документа). */
export const IconUpload = createIcon(
  <>
    <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2" />
    <path d="M7 9l5 -5l5 5" />
    <path d="M12 4l0 12" />
  </>,
);

/** Документ с галочкой: проверка подлинности. */
export const IconFileCheck = createIcon(
  <>
    <path d="M14 3v4a1 1 0 0 0 1 1h4" />
    <path d="M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2z" />
    <path d="M9 15l2 2l4 -4" />
  </>,
);

/** Кто на объекте: двое у открытой двери (табло присутствия, шаг 146). */
export const IconPresence = createIcon(
  <>
    <path d="M3 21h18" />
    <path d="M14 21v-16a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v16" />
    <path d="M17 13v.01" />
    <path d="M5 6.5a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" />
    <path d="M4 21v-6a3 3 0 0 1 6 0v6" />
    <path d="M10.5 9.6a1.75 1.75 0 1 0 0 -3.2" />
    <path d="M11.5 12.5a2.5 2.5 0 0 1 0.5 1.5v7" />
  </>,
);

/** Эвакуация: человек бежит к выходу. */
export const IconRun = createIcon(
  <>
    <path d="M13 4a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" />
    <path d="M4 17l5 1l.75 -1.5" />
    <path d="M15 21l0 -4l-4 -3l1 -6" />
    <path d="M7 12l0 -3l5 -1l3 3l3 1" />
  </>,
);

/** Домофония (шаг 177): видео терминала. */
export const IconVideo = createIcon(
  <>
    <path d="M15 10l4.553 -2.276a1 1 0 0 1 1.447 .894v6.764a1 1 0 0 1 -1.447 .894l-4.553 -2.276v-4z" />
    <path d="M3 8a2 2 0 0 1 2 -2h8a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-8a2 2 0 0 1 -2 -2z" />
  </>,
);

export const IconMicrophone = createIcon(
  <>
    <path d="M9 5a3 3 0 0 1 3 -3a3 3 0 0 1 3 3v5a3 3 0 0 1 -3 3a3 3 0 0 1 -3 -3z" />
    <path d="M5 10a7 7 0 0 0 14 0" />
    <path d="M8 21l8 0" />
    <path d="M12 17l0 4" />
  </>,
);

export const IconVolume = createIcon(
  <>
    <path d="M15 8a5 5 0 0 1 0 8" />
    <path d="M17.7 5a9 9 0 0 1 0 14" />
    <path d="M6 15h-2a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1h2l3.5 -4.5a.8 .8 0 0 1 1.5 .5v14a.8 .8 0 0 1 -1.5 .5l-3.5 -4.5" />
  </>,
);

export const IconVolumeOff = createIcon(
  <>
    <path d="M6 15h-2a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1h2l3.5 -4.5a.8 .8 0 0 1 1.5 .5v14a.8 .8 0 0 1 -1.5 .5l-3.5 -4.5" />
    <path d="M16 10l4 4m0 -4l-4 4" />
  </>,
);
