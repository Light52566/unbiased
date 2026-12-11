import { sharedListResponse } from '@/lists/sharedPage';

/**
 * `/shared/<token>`: a list shared by link, rendered on the web server as plain HTML for
 * anyone with the link (no sign-in, no JavaScript). `API_INTERNAL_URL` is only read here.
 */
export function GET(request: Request, params: Record<string, string>): Promise<Response> {
  return sharedListResponse(params.token, {
    apiUrl: process.env.API_INTERNAL_URL,
    acceptLanguage: request.headers.get('accept-language'),
  });
}
