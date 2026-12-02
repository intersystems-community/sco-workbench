import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ProcessService } from './process.service';
import { setApiBaseUrl } from '../core/api';
import type { DefinitionInput } from './process.models';

const DEF: DefinitionInput = {
  itemName: 'EarlyArrivalBP',
  binding: { impactedObjectType: 'SupplyShipment' },
  poolSize: 2,
  sqlGenerator: 'mock',
  nodes: [{ id: 'n1', kind: 'start', text: '' }],
  edges: [],
  nextNodeSeq: 2,
};

describe('ProcessService URLs', () => {
  let service: ProcessService;
  let http: HttpTestingController;

  beforeEach(() => {
    setApiBaseUrl('');
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    service = TestBed.inject(ProcessService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
    setApiBaseUrl('');
  });

  it('lists without query params by default', () => {
    service.list().subscribe();
    const req = http.expectOne((r) => r.url === '/api/processes');
    expect(req.request.method).toBe('GET');
    expect(req.request.params.keys()).toEqual([]);
  });

  it('filters the list by binding type and deployed=1', () => {
    service.list({ bindingType: 'SupplyShipment', deployed: true }).subscribe();
    const req = http.expectOne((r) => r.url === '/api/processes');
    expect(req.request.params.get('bindingType')).toBe('SupplyShipment');
    expect(req.request.params.get('deployed')).toBe('1');
  });

  it('does not send deployed=0 when the filter is false', () => {
    service.list({ deployed: false }).subscribe();
    const req = http.expectOne((r) => r.url === '/api/processes');
    expect(req.request.params.has('deployed')).toBe(false);
  });

  it('wraps the definition in { definition } for create, validate and update', () => {
    service.create(DEF).subscribe();
    service.validate(DEF).subscribe();
    service.update('7', DEF).subscribe();
    const create = http.expectOne((r) => r.url === '/api/processes' && r.method === 'POST');
    const validate = http.expectOne('/api/processes/validate');
    const update = http.expectOne('/api/processes/7');
    expect(create.request.body).toEqual({ definition: DEF });
    expect(validate.request.body).toEqual({ definition: DEF });
    expect(update.request.method).toBe('PUT');
    expect(update.request.body).toEqual({ definition: DEF });
  });

  it('encodes ids and node ids in the path (never trusts them raw)', () => {
    service.generate('7/../1', 'n2?x', { question: 'q', shape: 'scalar' }).subscribe();
    const req = http.expectOne((r) => r.method === 'POST');
    expect(req.request.url).toBe('/api/processes/7%2F..%2F1/nodes/n2%3Fx/generate');
  });

  it('hits the meta routes with their query params', () => {
    service.objectTypes().subscribe();
    service.properties('SupplyShipment').subscribe();
    service.records('SupplyShipment', 'SS-1', 5).subscribe();
    http.expectOne('/api/processes/meta/object-types');
    const props = http.expectOne((r) => r.url === '/api/processes/meta/properties');
    expect(props.request.params.get('type')).toBe('SupplyShipment');
    const recs = http.expectOne((r) => r.url === '/api/processes/meta/records');
    expect(recs.request.params.get('type')).toBe('SupplyShipment');
    expect(recs.request.params.get('search')).toBe('SS-1');
    expect(recs.request.params.get('limit')).toBe('5');
  });

  it('defaults the record page to 20 and an empty search', () => {
    service.records('SupplyShipment').subscribe();
    const recs = http.expectOne((r) => r.url === '/api/processes/meta/records');
    expect(recs.request.params.get('search')).toBe('');
    expect(recs.request.params.get('limit')).toBe('20');
  });

  it('uses the right verbs for the lifecycle routes', () => {
    service.get('7').subscribe();
    service.delete('7').subscribe();
    service.duplicate('7', 'Copy BP').subscribe();
    service.plan('7').subscribe();
    service.deploy('7', { planHash: 'h', overrideDrift: true }).subscribe();
    expect(http.expectOne((r) => r.url === '/api/processes/7' && r.method === 'GET')).toBeTruthy();
    expect(http.expectOne((r) => r.url === '/api/processes/7' && r.method === 'DELETE')).toBeTruthy();
    expect(http.expectOne('/api/processes/7/duplicate').request.body).toEqual({ itemName: 'Copy BP' });
    expect(http.expectOne('/api/processes/7/plan').request.method).toBe('GET');
    expect(http.expectOne('/api/processes/7/deploy').request.body).toEqual({
      planHash: 'h',
      overrideDrift: true,
    });
  });

  it('reads runs, one run, revisions and sources', () => {
    service.runs('7').subscribe();
    service.run('7', 42).subscribe();
    service.revisions('7').subscribe();
    service.revision('7', 3).subscribe();
    service.sources('7').subscribe();
    expect(http.expectOne((r) => r.url === '/api/processes/7/runs').request.params.get('limit')).toBe('50');
    http.expectOne('/api/processes/7/runs/42');
    http.expectOne('/api/processes/7/revisions');
    http.expectOne('/api/processes/7/revisions/3');
    http.expectOne('/api/processes/7/sources');
  });

  it('covers the node design-time routes', () => {
    service.preview('7', 'n2', { record: 'SS-1', useDraft: true }).subscribe();
    service.confirm('7', 'n2', { acceptFlags: ['FIXED_DATE'] }).subscribe();
    service.patchLogic('7', 'n2', { variableName: 'moreShipments' }).subscribe();
    service.deleteLogic('7', 'n2').subscribe();
    expect(http.expectOne('/api/processes/7/nodes/n2/preview').request.body).toEqual({ record: 'SS-1', useDraft: true });
    expect(http.expectOne('/api/processes/7/nodes/n2/confirm').request.body).toEqual({ acceptFlags: ['FIXED_DATE'] });
    const patch = http.expectOne((r) => r.url === '/api/processes/7/nodes/n2/logic' && r.method === 'PATCH');
    expect(patch.request.body).toEqual({ variableName: 'moreShipments' });
    http.expectOne((r) => r.url === '/api/processes/7/nodes/n2/logic' && r.method === 'DELETE');
  });

  it('prefixes the configured API origin at request time', () => {
    setApiBaseUrl('https://wb.example.com/');
    service.get('7').subscribe();
    http.expectOne('https://wb.example.com/api/processes/7');
  });
});
