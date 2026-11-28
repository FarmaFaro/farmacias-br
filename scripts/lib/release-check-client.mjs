import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {releaseCheckMarker} from '../../src/monitoring.js';

// Stateless HTTP handles each tool call separately from initialization.
export class ReleaseCheckClient extends Client {
  callTool(params, resultSchema, options) {
    return super.callTool({...params, _meta:{...params._meta, [releaseCheckMarker]:true}}, resultSchema, options);
  }
}
