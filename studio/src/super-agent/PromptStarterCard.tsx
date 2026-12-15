import { Button } from 'open-design-ui/button';
import type { ReactNode } from 'react';

export function PromptStarterCard({
  coverUrl, children, ...props
}: {
  coverUrl: string;
  title: string;
  'data-active'?: 'true';
  'aria-pressed'?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button type="button" variant="plain" className="om-sa-prompt-starter-card" {...props}>
      <img className="om-sa-prompt-starter-thumb" src={coverUrl} alt="" width={28} height={28} decoding="async" />
      {children}
    </Button>
  );
}
