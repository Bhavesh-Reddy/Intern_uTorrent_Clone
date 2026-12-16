import { ChangeDetectionStrategy, Component, input } from '@angular/core';

/** 16 px line icons drawn for this project. */
const ICONS: Record<string, string> = {
  add: 'M3 1.5h6.5L13 5v9.5H3zM9.5 1.5V5H13M8 7v5M5.5 9.5h5',
  link: 'M6.5 9.5l3-3M7 4.5l1.8-1.8a2.6 2.6 0 0 1 3.7 0l.8.8a2.6 2.6 0 0 1 0 3.7L11.5 9M9 11.5l-1.8 1.8a2.6 2.6 0 0 1-3.7 0l-.8-.8a2.6 2.6 0 0 1 0-3.7L4.500 7',
  create: 'M11.500 2l2.500 2.500L5.500 13l-3.300.800L3 10.500zM9.800 3.700l2.500 2.500',
  remove: 'M3 4.500h10M6 4.500V2.500h4v2M4.200 4.500l.6 9.500h6.400l.6-9.500M6.700 7v4.500M9.300 7v4.500',
  start: 'M4.500 2.500v11l9-5.500z',
  pause: 'M5 3v10M11 3v10',
  stop: 'M3.500 3.500h9v9h-9z',
  settings: 'M8 5.600a2.400 2.400 0 1 0 0 4.800 2.400 2.400 0 0 0 0-4.800M8 1.500v2M8 12.500v2M1.500 8h2M12.500 8h2M3.400 3.400l1.400 1.400M11.200 11.200l1.400 1.400M3.400 12.600l1.400-1.400M11.200 4.800l1.400-1.400',
  down: 'M8 2v10.500M3.800 8.500L8 12.700l4.200-4.200',
  up: 'M8 14V3.500M3.800 7.500L8 3.300l4.200 4.200',
  check: 'M2.800 8.500l3.400 3.500 7-8',
  error: 'M8 1.800a6.200 6.200 0 1 0 0 12.400A6.200 6.200 0 0 0 8 1.800M8 4.800v4M8 10.700v.600',
  refresh: 'M13 8a5 5 0 1 1-1.600-3.700M13 2v3h-3',
  list: 'M2.500 4h11M2.500 8h11M2.500 12h11',
  active: 'M4.500 13.500v-10M2 6l2.500-2.500L7 6M11.500 2.500v10M9 10l2.500 2.500L14 10',
  inactive: 'M3 8h10',
  folder: 'M1.500 3.500h4.500l1.500 2h7v8h-13z',
  file: 'M3.500 1.500h6L13 5v9.500H3.500zM9.500 1.500V5H13',
  label: 'M2 2h6l6 6-6 6-6-6zM5 5h.1',
  search: 'M7 2.500a4.500 4.500 0 1 0 0 9 4.500 4.500 0 0 0 0-9M10.300 10.300l3.700 3.700',
  close: 'M3.500 3.500l9 9M12.500 3.500l-9 9',
};

@Component({
  selector: 'app-icon',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path [attr.d]="path()" [attr.fill]="solid() ? 'currentColor' : 'none'" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round"/></svg>`,
  styles: `:host { display: inline-flex; flex: none; width: 16px; height: 16px; }`,
})
export class IconComponent {
  readonly name = input.required<string>();
  readonly solid = input(false);
  path(): string { return ICONS[this.name()] ?? ''; }
}
