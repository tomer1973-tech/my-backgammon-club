/**
 * Central nav item registry.
 * Both the sidebar (desktop) and bottom bar (mobile) read from this list.
 */

export interface NavItem {
  label:      string
  href:       string
  icon:       string   // lucide icon name
  matchExact?: boolean
  adminOnly?: boolean  // only shown to ADMIN role
  hideOnMobile?: boolean // omit from the mobile bottom bar (still in the desktop sidebar)
}

// Mobile bottom bar shows only items without hideOnMobile.
export const NAV_ITEMS: NavItem[] = [
  { label: 'Home',        href: '/',             icon: 'Trophy',        matchExact: true },
  { label: 'vs AI',       href: '/practice',     icon: 'Bot',           matchExact: true },
  { label: 'Players',     href: '/players',      icon: 'Users' },
  { label: 'Ranks',       href: '/leaderboard',  icon: 'Medal' },
  { label: 'Messages',    href: '/messages',     icon: 'MessageCircle' },
  { label: 'My Stats',    href: '/stats',        icon: 'BarChart2' },
  // Desktop sidebar only (Settings is the avatar in the phone's top bar):
  { label: 'Quick Game',  href: '/quick-game',   icon: 'Zap',           matchExact: true, hideOnMobile: true },
  { label: 'Lessons',     href: '/lessons',      icon: 'GraduationCap', matchExact: true, hideOnMobile: true },
  { label: 'Settings',    href: '/settings',     icon: 'Settings',                        hideOnMobile: true },
  { label: 'Local Play',  href: '/play',         icon: 'Dices',         matchExact: true, hideOnMobile: true },
  { label: 'Feed',        href: '/feed',          icon: 'Rss',           matchExact: true, hideOnMobile: true },
  { label: 'Schedule',    href: '/schedule',     icon: 'CalendarClock',                   hideOnMobile: true },
  { label: 'Rules',       href: '/rules',        icon: 'BookOpen',                        hideOnMobile: true },
  { label: 'Admin',       href: '/admin',        icon: 'ShieldCheck',   adminOnly: true,  hideOnMobile: true },
]
