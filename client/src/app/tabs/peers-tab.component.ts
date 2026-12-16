import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { ApiService } from '../api.service';
import { BytesPipe, SpeedPipe } from '../format';
import { poll } from '../poll';
import { ResizableDirective } from '../resizable.directive';

@Component({
  selector: 'app-peers-tab',
  imports: [BytesPipe, SpeedPipe, ResizableDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (peers(); as list) {
      <table class="grid">
        <thead><tr>
          <th resizable style="width: 150px">IP</th><th resizable style="width: 130px">Client</th>
          <th resizable style="width: 60px" title="D/d downloading, U/u uploading (small letter: wanted, but choked), I incoming, S snubbed, P on parole after a bad piece">Flags</th>
          <th resizable style="width: 110px">%</th><th resizable class="num" style="width: 86px">Down Speed</th><th resizable class="num" style="width: 86px">Up Speed</th>
          <th resizable class="num" style="width: 60px">Reqs</th><th resizable class="num" style="width: 86px">Downloaded</th><th resizable class="num" style="width: 86px">Uploaded</th><th></th>
        </tr></thead>
        <tbody>
          @for (p of list; track p.ip + p.port) {
            <tr>
              <td>{{ p.ip }}:{{ p.port }}</td><td>{{ p.client }}</td><td>{{ p.flags }}</td>
              <td><div class="bar" [class.green]="p.progress === 1"><i [style.width.%]="p.progress * 100"></i><span>{{ (p.progress * 100).toFixed(1) }}%</span></div></td>
              <td class="num">{{ p.dl_speed_bps | speed }}</td><td class="num">{{ p.ul_speed_bps | speed }}</td>
              <td class="num">{{ p.requests || '' }}</td>
              <td class="num">{{ p.downloaded | bytes: true }}</td><td class="num">{{ p.uploaded | bytes: true }}</td><td></td>
            </tr>
          }
        </tbody>
      </table>
      @if (list.length === 0) { <div class="empty">No peers are connected.</div> }
    }`,
})
export class PeersTabComponent {
  readonly hash = input.required<string>();
  private readonly api = inject(ApiService);
  readonly peers = poll(() => this.hash(), (h) => this.api.peers(h));
}
