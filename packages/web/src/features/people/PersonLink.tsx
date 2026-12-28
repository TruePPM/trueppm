import type { ComponentProps, ReactNode } from 'react';
import { Link } from 'react-router';
import { FOCUS_RING } from '@/components/page2/classes';

type LinkRest = Omit<ComponentProps<typeof Link>, 'to' | 'className' | 'children'>;

export interface PersonLinkProps extends LinkRest {
  /** From `usePersonLinks()`; `null` renders the name as plain text. */
  to: string | null;
  className?: string;
  children: ReactNode;
}

/** A person's name, linked to their record when the reader can open it. */
export function PersonLink({ to, className = '', children, ...rest }: PersonLinkProps) {
  if (to === null) return <span className={className}>{children}</span>;
  return (
    <Link
      to={to}
      className={`rounded underline decoration-p1-hairline-strong underline-offset-2 hover:decoration-current ${FOCUS_RING} ${className}`}
      {...rest}
    >
      {children}
    </Link>
  );
}
