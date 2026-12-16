import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { ApiService } from '../api.service';
import { DurationPipe } from '../format';
import { poll } from '../poll';
import { ResizableDirective } from '../resizable.directive';

@Component({
  selector: 'app-trackers-tab',
  imports: [DurationPipe, ResizableDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (data(); as d) {
      <table class="grid">
        <thead><tr>
          <th resizable style="width: 340px">Name</th><th resizable style="width: 200px">Status</th><th resizable style="width: 90px">Update In</th>
          <th resizable class="num" style="width: 60px">Seeds</th><th resizable class="num" style="width: 60px">Peers</th><th></th>
        </tr></thead>
        <tbody>
          <tr><td>[DHT]</td><td>{{ d.dht.status }}</td><td>{{ d.dht.next_in | duration }}</td><td></td><td class="num">{{ d.dht.peers }}</td><td></td></tr>
          <tr><td>[Peer Exchange]</td><td>{{ d.dht.status === 'disabled' ? 'disabled' : 'working' }}</td><td></td><td></td><td></td><td></td></tr>
          @for (t of d.trackers; track t.url) {
            <tr><td>{{ t.url }}</td><td [title]="t.message">{{ t.status === 'error' ? t.message : t.status === 'idle' ? 'waiting' : t.status }}</td><td>{{ t.next_in | duration }}</td>
              <td class="num">{{ t.seeds }}</td><td class="num">{{ t.peers }}</td><td></td></tr>
          }
        </tbody>
      </table>
    }`,
})
export class TrackersTabComponent {
  readonly hash = input.required<string>();
  private readonly api = inject(ApiService);
  readonly data = poll(() => this.hash(), (h) => this.api.trackers(h));
}
