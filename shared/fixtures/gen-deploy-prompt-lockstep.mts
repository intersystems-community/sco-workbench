// One-shot generator for shared/fixtures/deploy-prompt-lockstep.json. Run with:
//   npx tsx shared/fixtures/gen-deploy-prompt-lockstep.mts
// It writes the fixture from the BACKEND twin; the frontend spec then asserts the
// same file, which is what proves the two implementations agree.
import { writeFileSync } from 'node:fs';
import { buildDeployPrompt, type WizardJob } from '../../backend/test/live-source/helpers/deploy-prompt.js';

const classNameByObject: Record<string, string> = { Sales: 'SC.Data.Sales', Orders: 'SC.Data.Orders' };

const cases: { name: string; job: WizardJob }[] = [
  {
    name: 'sftp — key-pair auth, FileSpec filter',
    job: {
      id: 'a1b2c3',
      name: 'SFTP Sales Drop',
      status: 'draft',
      sourceType: 'ftp',
      sourceName: 'sftp.example.com',
      source: {
        type: 'ftp',
        adapterType: 'FTP',
        ftpSftp: true,
        ftpHost: 'sftp.example.com',
        ftpPort: '',
        ftpPath: '/home/scoci/in/',
        ftpFileSpec: '*.csv',
        ftpCredentialName: 'sftp_example_com_9f1',
        sftpPublicKeyFile: '/opt/keys/id_rsa.pub',
        sftpPrivateKeyFile: '/opt/keys/id_rsa',
      },
      targetClass: 'Sales',
      hasHeader: true,
      columns: [
        { name: 'ID', type: 'String', targetProperty: 'uid' },
        { name: 'Name', type: 'String', targetProperty: 'name', transform: 'ToUpper' },
        { name: 'Amount', type: 'Integer', targetProperty: 'amount' },
        { name: 'Ignored', type: 'String' },
      ],
    } as WizardJob,
  },
  {
    name: 'ftp — password auth, explicit port',
    job: {
      id: 'd4e5f6',
      name: 'FTP Orders',
      source: {
        type: 'ftp',
        adapterType: 'FTP',
        ftpSftp: false,
        ftpHost: 'ftp.example.com',
        ftpPort: '2121',
        ftpPath: '/',
        ftpFileSpec: 'orders*.csv',
        ftpCredentialName: 'ftpci_71c',
      },
      targetClass: 'Orders',
      hasHeader: false,
      columns: [
        { name: 'OrderId', type: 'String', targetProperty: 'uid' },
        { name: 'Placed', type: 'Date', targetProperty: 'placedOn' },
        { name: 'Code', type: 'String', targetProperty: 'code', transform: 'SubString', transformArgs: { start: '1', end: '8' } },
      ],
    } as WizardJob,
  },
  {
    name: 'cloud — AWS S3 bucket + prefix',
    job: {
      id: '77aa88',
      name: 'S3 Sales',
      source: {
        type: 'cloud',
        adapterType: 'Cloud',
        cloudBucket: 'sco-live-source',
        cloudRegion: 'us-east-1',
        cloudCredentialsFile: '/opt/aws/credentials',
        cloudBlobPrefix: 'run-42/',
        cloudBlobPattern: 'sales.csv',
      },
      targetClass: 'Sales',
      hasHeader: true,
      columns: [
        { name: 'ID', type: 'String', targetProperty: 'uid' },
        { name: 'Region', type: 'String', targetProperty: 'region' },
        { name: 'Amount', type: 'Decimal', targetProperty: 'amount' },
      ],
    } as WizardJob,
  },
  {
    name: 'database — PostgreSQL, string CAST + key column added to the SELECT',
    job: {
      id: 'bb99cc',
      name: 'PG Sales',
      source: {
        type: 'database',
        adapterType: 'SQL',
        dbType: 'PostgreSQL',
        dbDsn: 'jdbc:postgresql://db.example.com:5432/scoci ',
        dbQuery: 'SELECT * FROM public.sales',
        dbCredentialName: 'scoci_3ef',
        dbKeyField: 'row_id',
        dbDriverClasspath: '/opt/jdbc/postgresql.jar',
      },
      dataEntity: { nameLabel: 'Table', name: 'sales', sourceLabel: 'Schema', source: 'public' },
      targetClass: 'Sales',
      hasHeader: true,
      columns: [
        { name: 'uid', type: 'String', targetProperty: 'uid' },
        { name: 'name', type: 'String', targetProperty: 'name' },
        { name: 'amount', type: 'Integer', targetProperty: 'amount' },
      ],
    } as WizardJob,
  },
];

const fixture = {
  _comment:
    'Cross-workspace lockstep for the Deploy button\'s agent prompt. Asserted by ' +
    'frontend/src/app/data-integration/deploy-prompt.spec.ts AND ' +
    'backend/test/unit/deploy-prompt-lockstep.test.ts, so a drift in either ' +
    'implementation reddens one of them. `promptLines` join with \\n to give the ' +
    'exact prompt. Regenerate with shared/fixtures/gen-deploy-prompt-lockstep.mts.',
  classNameByObject,
  cases: cases.map((c) => ({
    name: c.name,
    job: c.job,
    promptLines: buildDeployPrompt(c.job, classNameByObject).split('\n'),
  })),
};

writeFileSync(new URL('./deploy-prompt-lockstep.json', import.meta.url), `${JSON.stringify(fixture, null, 2)}\n`);
console.log(`wrote ${fixture.cases.length} cases`);
