import type { ReactNode } from 'react';

/** 属性面板里的一节：标题加内容。 */
export function PropertySection({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="mg-property-section">
      <h3>{title}</h3>
      {children}
    </section>
  );
}
