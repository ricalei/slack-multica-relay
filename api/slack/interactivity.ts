import {
  serve,
  type VercelLikeRequest,
  type VercelLikeResponse,
} from "../../src/vercel.js";
import { routeInteractivity } from "../../src/chief-interactivity.js";
import { routeDigestModalInteractivity } from "../../src/digest-modal.js";
import { routeDigestPanelInteractivity } from "../../src/digest-panel.js";
import { routeDmFollowupInteractivity } from "../../src/dm-followup.js";
import { acceptSlackInteractivity } from "../../src/review-forward.js";
import { routeSentryBatchInteractivity } from "../../src/sentry-batch-resolve.js";
import { routeSentryActionInteractivity } from "../../src/sentry-action.js";

export const config = { api: { bodyParser: false } };

export default async function handler(
  request: VercelLikeRequest,
  response: VercelLikeResponse,
): Promise<void> {
  await serve(request, response, (req) => routeSentryBatchInteractivity(req, (singleReq) =>
    routeInteractivity(singleReq, (modalReq) =>
      routeDigestModalInteractivity(modalReq, (panelReq) =>
        routeDigestPanelInteractivity(panelReq, (dmReq) =>
          routeDmFollowupInteractivity(dmReq, (sentryReq) =>
            routeSentryActionInteractivity(sentryReq, acceptSlackInteractivity),
          ),
        ),
      ),
    ),
  ));
}
