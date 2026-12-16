import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { StoreService } from './store.service';
import { FilesTabComponent } from './tabs/files-tab.component';
import { InfoTabComponent } from './tabs/info-tab.component';
import { LoggerTabComponent } from './tabs/logger-tab.component';
import { PeersTabComponent } from './tabs/peers-tab.component';
import { PiecesTabComponent } from './tabs/pieces-tab.component';
import { SpeedTabComponent } from './tabs/speed-tab.component';
import { TrackersTabComponent } from './tabs/trackers-tab.component';

const TABS = ['Files', 'Info', 'Peers', 'Trackers', 'Pieces', 'Speed', 'Logger'] as const;

@Component({
  selector: 'app-details',
  imports: [FilesTabComponent, InfoTabComponent, PeersTabComponent, TrackersTabComponent, PiecesTabComponent, SpeedTabComponent, LoggerTabComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="tabs" role="tablist">
      @for (t of tabs; track t) { <button role="tab" [attr.aria-selected]="tab() === t" [class.on]="tab() === t" (click)="tab.set(t)">{{ t }}</button> }
    </div>
    <div class="body">
      @if (tab() === 'Speed') { <app-speed-tab/> }
      @else if (tab() === 'Logger') { <app-logger-tab/> }
      @else if (hash()) {
        @switch (tab()) {
          @case ('Files') { <app-files-tab [hash]="hash()!"/> }
          @case ('Info') { <app-info-tab [hash]="hash()!"/> }
          @case ('Peers') { <app-peers-tab [hash]="hash()!"/> }
          @case ('Trackers') { <app-trackers-tab [hash]="hash()!"/> }
          @case ('Pieces') { <app-pieces-tab [hash]="hash()!"/> }
        }
      } @else { <div class="empty">Select a torrent to see its details.</div> }
    </div>`,
  styles: `
    :host { display: flex; flex-direction: column; min-height: 0; }
    .tabs { display: flex; flex: none; height: 24px; padding: 2px 4px 0; border-bottom: 1px solid var(--line); }
    .tabs button { height: 22px; padding: 0 12px; background: none; border: 1px solid transparent; border-bottom: 0; }
    .tabs button:hover { background: var(--hover); }
    .tabs button.on { height: 23px; background: var(--surface); border-color: var(--line); }
    .body { flex: 1; min-height: 0; overflow: auto; background: var(--surface); }
  `,
})
export class DetailsComponent {
  private readonly store = inject(StoreService);
  readonly tabs = TABS;
  readonly tab = signal<(typeof TABS)[number]>('Files');
  readonly hash = computed(() => this.store.current()?.info_hash);
}
