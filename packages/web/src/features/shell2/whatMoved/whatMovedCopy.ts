/**
 * Everything the "what moved" notice says, in one place: a move is one line here and
 * one row in the docs table the link opens. State only what is true of the shell as built.
 */
export const WHAT_MOVED = {
  title: 'The layout has changed',
  lines: [
    'A project or program opens with tabs at the top. Views that are not in a tab are under More.',
    'Work lists every program and project. Inbox holds your notifications.',
    'Workspace and personal settings are in your account menu.',
    'Some Board and Schedule options were removed, such as saved Board views and Focus chain.',
    'To go back for now, open your account menu and choose Switch to previous layout.',
  ],
  linkLabel: 'See everything that moved',
  href: 'https://docs.trueppm.com/features/interface/#what-moved-and-what-was-removed',
  saveFailed: "Couldn't save that you closed the layout notice. It will show again next time.",
} as const;
