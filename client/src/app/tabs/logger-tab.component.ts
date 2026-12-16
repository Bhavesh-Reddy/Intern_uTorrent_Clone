import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ApiService } from '../api.service';
import { poll } from '../poll';

@Component({
  selector: 'app-logger-tab',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="log selectable">
      @for (l of lines(); track $index) {
        <div [class.error]="l.level === 'error'">[{{ time(l.at) }}] {{ l.torrent ? l.torrent + ': ' : '' }}{{ l.message }}</div>
      }
    </div>`,
  styles: `.log { padding: 4px 8px; } .log div { white-space: pre-wrap; overflow-wrap: anywhere; }`,
})
export class LoggerTabComponent {
  private readonly api = inject(ApiService);
  /** Newest first, so new lines are visible without scrolling. */
  readonly lines = poll(() => 'all', async () => (await this.api.logs()).reverse(), 2000);
  time(s: string): string { return new Date(s).toLocaleTimeString(); }
}
