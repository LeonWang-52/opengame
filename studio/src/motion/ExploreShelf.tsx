import type { ReactNode, Ref } from 'react';
import { Button } from 'open-design-ui/button';
import { CategoryStrip } from './CategoryStrip';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';

export function ExploreShelf<T extends string>({ title, categoriesLabel, categories, selected, onCategory, action, onOpen, roundedAction, renderCategory, filters, extraAction, plainCategoryArrows, categoryVariant, animateSelection, sectionRef, children }: {
  title: string; categoriesLabel: string; categories: readonly (readonly [T, string])[]; selected: T;
  renderCategory?: (id: T) => ReactNode; onCategory: (id: T) => void; action?: string; roundedAction?: boolean; onOpen?: (trigger: HTMLButtonElement) => void;
  filters?: ReactNode; extraAction?: ReactNode; plainCategoryArrows?: boolean; categoryVariant?: 'rounded'; animateSelection?: boolean; sectionRef?: Ref<HTMLElement>; children: ReactNode;
}) {
  const { t } = useI18n();
  const roundedCategories = categoryVariant === 'rounded';
  return <section ref={sectionRef} className="om-explore-shelf" aria-label={t(title)}>
    <header className="om-discovery-heading">
      <h2>{t(title)}</h2>
      {(action && onOpen || extraAction) && <div className="om-control-row">
        {action && onOpen && <Button type="button" variant="secondary"
          className={roundedAction ? 'om-button om-template-shelf-action' : 'om-button'}
          onClick={event => onOpen(event.currentTarget)}>
          {t(action)}<RemixIcon name={roundedAction ? 'arrow-right-double-line' : 'arrow-right-line'} size={16} />
        </Button>}
        {extraAction}
      </div>}
    </header>
    <div className="om-shelf-toolbar" data-category-variant={categoryVariant}>
      <CategoryStrip label={categoriesLabel} selection={selected} plainArrows={plainCategoryArrows}>
        {categories.map(([value, name]) => <Button key={value} type="button" variant={roundedCategories ? 'plain' : 'secondary'}
          className={roundedCategories ? 'om-filter-pill' : 'om-button om-filter-pill'} aria-label={t(name)} aria-pressed={selected === value}
          onClick={() => onCategory(value)}>{renderCategory?.(value) ?? t(name)}</Button>)}
      </CategoryStrip>
      {filters}
    </div>
    {animateSelection ? <div key={selected} className="om-route-surface">{children}</div> : children}
  </section>;
}
