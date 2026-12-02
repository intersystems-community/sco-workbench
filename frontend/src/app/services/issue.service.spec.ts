import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { IssueService, apiErrorMessage } from './issue.service';

describe('IssueService — analysis routes', () => {
  let service: IssueService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    service = TestBed.inject(IssueService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  it('polls the live endpoint, with the uid encoded', () => {
    service.live('a/b c').subscribe();
    const req = http.expectOne('/api/issues/a%2Fb%20c/analysis/live');
    expect(req.request.method).toBe('GET');
    req.flush({ live: {} });
  });

  it('starts an analysis with or without a process name', () => {
    service.runAnalysis('g-1', 'EarlyArrivalBP').subscribe();
    const named = http.expectOne('/api/issues/g-1/analysis');
    expect(named.request.method).toBe('POST');
    expect(named.request.body).toEqual({ processName: 'EarlyArrivalBP' });
    named.flush({ analysis: {} });

    service.runAnalysis('g-1').subscribe();
    expect(http.expectOne('/api/issues/g-1/analysis').request.body).toEqual({});
  });

  it('closes with the comment as the body', () => {
    service.close('g-1', 'Accepted recommendation: x').subscribe();
    const req = http.expectOne('/api/issues/g-1/close');
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({ comment: 'Accepted recommendation: x' });
    req.flush({ issue: {} });
  });

  it('asks for deployed processes of one binding type, and a revision snapshot', () => {
    service.analysisProcesses('Supply Shipment').subscribe();
    const list = http.expectOne((r) => r.url === '/api/processes');
    expect(list.request.params.get('bindingType')).toBe('Supply Shipment');
    expect(list.request.params.get('deployed')).toBe('1');
    list.flush({ processes: [] });

    service.revision('7', 4).subscribe();
    http.expectOne('/api/processes/7/revisions/4').flush({ revision: {} });
  });
});

describe('apiErrorMessage', () => {
  it('prefers the backend envelope, then the transport message, then the fallback', () => {
    expect(apiErrorMessage({ error: { error: 'Comment too long' }, message: 'Http failure' }, 'x')).toBe('Comment too long');
    expect(apiErrorMessage({ error: { error: '  ' }, message: 'Http failure' }, 'x')).toBe('Http failure');
    expect(apiErrorMessage({ error: 'not an object' }, 'Fallback')).toBe('Fallback');
    expect(apiErrorMessage(null, 'Fallback')).toBe('Fallback');
  });
});
