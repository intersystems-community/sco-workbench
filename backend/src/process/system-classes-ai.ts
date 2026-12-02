/**
 * The SCO AI Assistant system classes (design §10.2.2, §11.4, §14), compiled by the
 * core's ensureSystemClasses() after the core classes, in the order listed here.
 * Every class carries `Parameter WBVERSION = 1` (installedSystemVersion() takes the
 * minimum across all system classes).
 *
 * - SC.Workbench.Integration.Batch — batch markers written by the generated
 *   data-integration services (one row per file) and, for SQL sources, by the
 *   pipeline BPL (one running row per quiet-separated burst of messages).
 * - SC.Workbench.AI.ContextRefreshRequest / ContextRefreshLog — the request and log
 *   rows behind the status-bar indicator.
 * - SC.Workbench.AI.ContextRefresh — Request (log + start now, or coalesce into the
 *   running refresh's single follow-up), Run (background job: wait for SCO's own
 *   index task, runAIContextProcessingTasks(), repeat once), OnTask (the every-minute
 *   watcher: SQL-source quiet rule and the hourly safety net), EnsureTask.
 * - SC.Workbench.AI.EntitySearch — embedded Python mirroring
 *   SCOIRISVector.similarity_search on the NER table, with scores.
 * - SC.Workbench.AI.Generate — runs one RunAIAssistant call in a background job, so
 *   the backend can poll it with a timeout instead of blocking Node's event loop on
 *   a synchronous Native call (a real call measured 314 s on the local SCO). Each
 *   call gets its own process, which also sidesteps the span-processor leak (AJ1).
 *
 * Verified live rules applied throughout: postconditionals without spaces, no formal
 * argument named `output`, no `//` comments between members, RETURN (not QUIT with
 * an argument) inside TRY, no SQL reserved words as column names (`trigger` is one).
 *
 * Test seam: `^SC.Workbench.AI.Refresh("simulate", …)` lets the integration suite
 * exercise the refresh state machine without spending Azure calls — "configured"
 * (0|1), "refresh" (seconds to hang; negative = fail) and "scoTaskUntil" (UTC ODBC
 * timestamp until which SCO's own index task counts as running). Production never
 * sets it.
 */

export const BATCH_CLASS = 'SC.Workbench.Integration.Batch';
export const BATCH_TABLE = 'SC_Workbench_Integration.Batch';
export const REFRESH_CLASS = 'SC.Workbench.AI.ContextRefresh';
export const REFRESH_REQUEST_CLASS = 'SC.Workbench.AI.ContextRefreshRequest';
export const REFRESH_REQUEST_TABLE = 'SC_Workbench_AI.ContextRefreshRequest';
export const REFRESH_LOG_CLASS = 'SC.Workbench.AI.ContextRefreshLog';
export const REFRESH_LOG_TABLE = 'SC_Workbench_AI.ContextRefreshLog';
export const ENTITY_SEARCH_CLASS = 'SC.Workbench.AI.EntitySearch';
export const GENERATE_CLASS = 'SC.Workbench.AI.Generate';

/** The global holding the refresh lock, job id, safety-net clock and test seam. */
export const REFRESH_GLOBAL = '^SC.Workbench.AI.Refresh';

const BATCH_SOURCE = String.raw`/// One data-integration batch: one file of a file-family pipeline, or one burst of messages of a SQL pipeline.
/// Written by the generated pipeline classes (design §14.4); read by the AI context refresh watcher and the Workbench.
/// Installed by the SCO Workbench; do not edit.
Class SC.Workbench.Integration.Batch Extends %Persistent
{

Parameter WBVERSION = 1;

/// The Workbench integration id (the N of SC.Workbench.IntegrationN).
Property integrationId As %String(MAXLEN = 64) [ Required ];

/// file: one OnProcessInput call; sql: messages until the pipeline is quiet.
Property kind As %String(VALUELIST = ",file,sql") [ InitialExpression = "file" ];

/// The business service config name.
Property hostName As %String(MAXLEN = 256);

/// SQL pipelines: the business process whose queue must be empty before the batch is finished.
Property processName As %String(MAXLEN = 256);

/// File name, or "SQL poll".
Property sourceName As %String(MAXLEN = 512);

Property status As %String(VALUELIST = ",running,complete,failed") [ InitialExpression = "running" ];

Property rowsOk As %Integer [ InitialExpression = 0 ];

Property rowsFailed As %Integer [ InitialExpression = 0 ];

/// UTC.
Property startedAt As %TimeStamp;

/// UTC.
Property endedAt As %TimeStamp;

/// SQL pipelines: when the last message was processed (UTC).
Property lastActivityAt As %TimeStamp;

Property errorText As %String(MAXLEN = 1000);

/// What ContextRefresh.Request answered when the batch ended (started, queued, not-configured, ...).
Property refreshRequest As %String(MAXLEN = 32);

Index integrationIdx On (integrationId, status);

/// Start a file batch. Returns the batch, or "" when it could not be written (never throws: a marker must not break a load).
ClassMethod Begin(integrationId As %String, hostName As %String, source As %String = "") As SC.Workbench.Integration.Batch
{
	set batch = ""
	try {
		set obj = ..%New()
		set obj.integrationId = integrationId, obj.kind = "file", obj.hostName = hostName
		set obj.sourceName = $extract(source, 1, 512), obj.startedAt = ..Now()
		set sc = obj.%Save()
		set:$$$ISOK(sc) batch = obj
	} catch {
		set batch = ""
	}
	quit batch
}

/// Finish a file batch: complete or failed, with its counts. Requests an AI context refresh when rows were upserted. Never throws.
Method End(rowsOk As %Integer = 0, rowsFailed As %Integer = 0, sc As %Status = 1) As %String
{
	set requested = ""
	try {
		set ..rowsOk = +rowsOk, ..rowsFailed = +rowsFailed, ..endedAt = ..Now()
		set ..status = $select($$$ISERR(sc): "failed", 1: "complete")
		set:$$$ISERR(sc) ..errorText = $extract($system.Status.GetErrorText(sc), 1, 1000)
		if ..rowsOk > 0 {
			set requested = ..RequestRefresh("integration", ..integrationId_" "_..hostName_": "_..sourceName_" ("_..rowsOk_" rows)")
			set ..refreshRequest = requested
		}
		do ..%Save()
	} catch {
		set requested = "error"
	}
	quit requested
}

/// SQL pipelines: record one processed message (ok = upserted). Opens a running SQL batch when there is none. Never throws.
ClassMethod Touch(integrationId As %String, hostName As %String, processName As %String, ok As %Boolean = 1)
{
	set locked = 0
	try {
		lock +^SC.Workbench.Integration.Batch("sql", integrationId):2
		set locked = $test
		set id = "", obj = ""
		&sql(SELECT TOP 1 ID INTO :id FROM SC_Workbench_Integration.Batch WHERE integrationId = :integrationId AND kind = 'sql' AND status = 'running' ORDER BY ID DESC)
		set:SQLCODE=0 obj = ..%OpenId(id)
		if '$isobject(obj) {
			set obj = ..%New()
			set obj.integrationId = integrationId, obj.kind = "sql", obj.sourceName = "SQL poll"
			set obj.hostName = hostName, obj.processName = processName, obj.startedAt = ..Now()
		}
		if ok {
			set obj.rowsOk = obj.rowsOk + 1
		} else {
			set obj.rowsFailed = obj.rowsFailed + 1
		}
		set obj.lastActivityAt = ..Now()
		do obj.%Save()
	} catch {
		set locked = locked
	}
	lock:locked -^SC.Workbench.Integration.Batch("sql", integrationId)
}

/// SQL pipelines: close every running SQL batch that has sent nothing for 3 poll intervals while its process queue is empty, and request a refresh for those that upserted rows. Returns how many were closed.
ClassMethod CloseQuiet() As %Integer
{
	set closed = 0
	try {
		set rs = ##class(%SQL.Statement).%ExecDirect(, "SELECT ID FROM SC_Workbench_Integration.Batch WHERE kind = 'sql' AND status = 'running'")
		while rs.%Next() {
			set id = rs.%Get("ID")
			set obj = ..%OpenId(id)
			continue:'$isobject(obj)
			continue:'..IsQuiet(obj)
			set key = obj.integrationId
			lock +^SC.Workbench.Integration.Batch("sql", key):2
			continue:'$test
			do obj.%Reload()
			if (obj.status = "running") && ..IsQuiet(obj) {
				set obj.status = "complete", obj.endedAt = obj.lastActivityAt
				if obj.rowsOk > 0 {
					set obj.refreshRequest = ..RequestRefresh("integration-sql", key_" "_obj.hostName_": "_obj.rowsOk_" rows")
				}
				do obj.%Save()
				set closed = closed + 1
			}
			lock -^SC.Workbench.Integration.Batch("sql", key)
		}
	} catch {
		set closed = closed
	}
	quit closed
}

/// Quiet: no message for 3 poll intervals, and nothing left in the process queue.
ClassMethod IsQuiet(obj As SC.Workbench.Integration.Batch) As %Boolean
{
	set interval = ..PollInterval(obj.hostName)
	quit:..SecondsSince(obj.lastActivityAt)<(3*interval) 0
	set queued = 0
	try {
		set:obj.processName'="" queued = +##class(Ens.Queue).GetCount(obj.processName)
	} catch {
		set queued = 0
	}
	quit queued=0
}

/// The business service's CallInterval in seconds (5 when it cannot be read).
ClassMethod PollInterval(host As %String) As %Integer
{
	set value = ""
	try {
		set value = ##class(Ens.Director).GetAdapterSettingValue(host, "CallInterval", .sc)
	} catch {
		set value = ""
	}
	quit $select(+value>0: +value, 1: 5)
}

ClassMethod RequestRefresh(trigger As %String, detail As %String) As %String
{
	quit:'##class(%Dictionary.CompiledClass).%ExistsId("SC.Workbench.AI.ContextRefresh") "not-installed"
	quit $classmethod("SC.Workbench.AI.ContextRefresh", "Request", trigger, detail)
}

/// Seconds from a UTC ODBC timestamp until now (a very large number when it is empty or invalid).
ClassMethod SecondsSince(ts As %String) As %Integer
{
	set then = ""
	try {
		set:ts'="" then = $zdatetimeh(ts, 3)
	} catch {
		set then = ""
	}
	quit:then="" 999999999
	set now = $ztimestamp
	quit ((+now - +then) * 86400) + ($piece(now, ",", 2) - $piece(then, ",", 2)) \ 1
}

ClassMethod Now() As %String
{
	quit $zdatetime($ztimestamp, 3, 1, 3)
}

}
`;

const REFRESH_REQUEST_SOURCE = String.raw`/// One request for an SCO AI context refresh (design §14.3).
/// Installed by the SCO Workbench; do not edit.
Class SC.Workbench.AI.ContextRefreshRequest Extends %Persistent
{

Parameter WBVERSION = 1;

/// sample-data | integration | integration-sql | safety-net | ...
Property triggerName As %String(MAXLEN = 64) [ Required ];

Property detail As %String(MAXLEN = 1000);

/// UTC.
Property requestedAt As %TimeStamp;

/// pending: waiting for a refresh; taken: covered by the refresh logId; not-configured: nothing ran.
Property state As %String(VALUELIST = ",pending,taken,not-configured") [ InitialExpression = "pending" ];

/// The SC.Workbench.AI.ContextRefreshLog row that covered it.
Property logId As %Integer;

Index stateIdx On state;

}
`;

const REFRESH_LOG_SOURCE = String.raw`/// One SCO AI context refresh run, or one request logged as not configured (design §14.3).
/// Installed by the SCO Workbench; do not edit.
Class SC.Workbench.AI.ContextRefreshLog Extends %Persistent
{

Parameter WBVERSION = 1;

/// Comma-separated distinct triggers of the requests it covered.
Property triggers As %String(MAXLEN = 2000);

/// How many requests it covered.
Property requests As %Integer;

/// UTC.
Property startedAt As %TimeStamp;

/// UTC.
Property finishedAt As %TimeStamp;

/// waiting (for SCO's own index task) | running | ok | failed | not-configured
Property outcome As %String(VALUELIST = ",waiting,running,ok,failed,not-configured");

Property outcomeText As %String(MAXLEN = 2000);

Property waitedSeconds As %Integer [ InitialExpression = 0 ];

Property ddlRows As %Integer;

Property nerRows As %Integer;

/// The background job's process id.
Property job As %Integer;

}
`;

const REFRESH_SOURCE = String.raw`/// Automatic SCO AI context refresh (design §14.3): requests, the background refresh job, and the every-minute watcher task.
/// Installed by the SCO Workbench; do not edit.
Class SC.Workbench.AI.ContextRefresh Extends %SYS.Task.Definition
{

Parameter WBVERSION = 1;

Parameter TaskName = "SCO Workbench AI context refresh";

/// Seconds between checks while SCO's own index task runs.
Parameter WAITSTEP = 10;

/// Longest wait for SCO's own index task, in seconds.
Parameter WAITMAX = 3600;

/// The safety net runs at most this often, in seconds.
Parameter SAFETYINTERVAL = 3600;

/// Most refreshes one background job runs back to back (the first plus follow-ups).
Parameter MAXROUNDS = 10;

/// Log a request and start a refresh at once, or, when one is running, leave it for that job's single follow-up.
/// Returns started | queued | not-configured | error. Never throws.
ClassMethod Request(trigger As %String, detail As %String = "") As %String
{
	set outcome = "error"
	try {
		set req = ##class(SC.Workbench.AI.ContextRefreshRequest).%New()
		set req.triggerName = $extract(trigger, 1, 64), req.detail = $extract(detail, 1, 1000), req.requestedAt = ..Now()
		if '..IsConfigured() {
			set req.state = "not-configured"
			$$$ThrowOnError(req.%Save())
			do ..LogNotConfigured(req.triggerName)
			set outcome = "not-configured"
		} else {
			set req.state = "pending"
			$$$ThrowOnError(req.%Save())
			if ..IsRunning() {
				set outcome = "queued"
			} else {
				job ##class(SC.Workbench.AI.ContextRefresh).Run()
				set outcome = "started"
			}
		}
	} catch {
		set outcome = "error"
	}
	quit outcome
}

/// The background job: one refresh for everything pending, then one more if requests arrived meanwhile.
/// The lock makes it single-instance; a job that dies releases it.
ClassMethod Run()
{
	set rounds = 0
	for {
		lock +^SC.Workbench.AI.Refresh:2
		quit:'$test
		set ^SC.Workbench.AI.Refresh("job") = $job
		while (..PendingCount() > 0) && (rounds < ..#MAXROUNDS) {
			set rounds = rounds + 1
			quit:..RefreshOnce()=""
		}
		kill ^SC.Workbench.AI.Refresh("job")
		lock -^SC.Workbench.AI.Refresh#"I"
		quit:..PendingCount()=0
		quit:rounds'<..#MAXROUNDS
	}
}

/// One refresh covering every pending request. Returns the log row id, or "" when no pending request could be taken
/// (for example a row still locked by an open transaction): then nothing runs and no log row is kept.
ClassMethod RefreshOnce() As %String
{
	set logId = ""
	try {
		set log = ##class(SC.Workbench.AI.ContextRefreshLog).%New()
		set log.startedAt = ..Now(), log.job = $job, log.outcome = "running"
		$$$ThrowOnError(log.%Save())
		set logId = log.%Id()
		set triggers = "", count = 0
		set rs = ##class(%SQL.Statement).%ExecDirect(, "SELECT ID FROM SC_Workbench_AI.ContextRefreshRequest WHERE state = 'pending' ORDER BY ID")
		while rs.%Next() {
			set req = ##class(SC.Workbench.AI.ContextRefreshRequest).%OpenId(rs.%Get("ID"))
			continue:'$isobject(req)
			set req.state = "taken", req.logId = logId
			continue:$$$ISERR(req.%Save())
			set count = count + 1
			set:(","_triggers_",")'[(","_req.triggerName_",") triggers = triggers_$select(triggers="": "", 1: ",")_req.triggerName
		}
		if count=0 {
			do ##class(SC.Workbench.AI.ContextRefreshLog).%DeleteId(logId)
			return ""
		}
		set log.triggers = triggers, log.requests = count
		if '..IsConfigured() {
			set log.outcome = "not-configured", log.finishedAt = ..Now()
			do log.%Save()
			return logId
		}
		set waited = 0
		if ..ScoTaskRunning() {
			set log.outcome = "waiting"
			do log.%Save()
			while ..ScoTaskRunning() && (waited < ..#WAITMAX) {
				hang ..#WAITSTEP
				set waited = waited + ..#WAITSTEP
			}
		}
		set log.waitedSeconds = waited, log.outcome = "running"
		do log.%Save()
		set ok = 0, text = ""
		try {
			set sc = ..DoRefresh()
			set ok = $$$ISOK(sc)
			set:'ok text = $system.Status.GetErrorText(sc)
		} catch inner {
			set ok = 0, text = $system.Status.GetErrorText(inner.AsStatus())
		}
		set:ok&&($get(^SC.Workbench.AI.Refresh("simulate", "refresh"))="") ^SC.Workbench.AI.Refresh("lastOk") = log.startedAt
		set log.outcome = $select(ok: "ok", 1: "failed"), log.outcomeText = $extract(text, 1, 2000)
		set log.ddlRows = ..CountRows("SC_Core_AI_Vector.DDL"), log.nerRows = ..CountRows("SC_Core_AI_Vector.NER")
		set log.finishedAt = ..Now()
		do log.%Save()
	} catch ex {
		if $isobject($get(log)) {
			set log.outcome = "failed", log.outcomeText = $extract($system.Status.GetErrorText(ex.AsStatus()), 1, 2000), log.finishedAt = ..Now()
			do log.%Save()
		}
	}
	quit logId
}

/// SCO's own refresh, synchronously (ProcessDDL, then ReverseIndex).
ClassMethod DoRefresh() As %Status
{
	set sim = $get(^SC.Workbench.AI.Refresh("simulate", "refresh"))
	if sim'="" {
		hang $select(+sim>0: +sim, 1: 0)
		quit:+sim<0 $$$ERROR($$$GeneralError, "Simulated refresh failure")
		quit $$$OK
	}
	quit $classmethod("SC.Core.AI.Tasks.TaskScheduler", "runAIContextProcessingTasks")
}

/// SCO's own {ns}_ProcessDDLTask or {ns}_ReverseIndexTask is running right now.
ClassMethod ScoTaskRunning() As %Boolean
{
	set until = $get(^SC.Workbench.AI.Refresh("simulate", "scoTaskUntil"))
	quit:until'="" ##class(SC.Workbench.Integration.Batch).SecondsSince(until)<0
	set running = 0, ns = $namespace
	try {
		set rs = ##class(%SQL.Statement).%ExecDirect(, "SELECT RunningJobNumber FROM %SYS.Task WHERE NameSpace = ? AND (Name = ? OR Name = ?)", ns, ns_"_ProcessDDLTask", ns_"_ReverseIndexTask")
		while rs.%Next() {
			set pid = rs.%Get("RunningJobNumber")
			set:(pid'="")&&($data(^$JOB(pid))) running = 1
		}
	} catch {
		set running = 0
	}
	quit running
}

/// SCO AI credentials are configured and enabled, and the AI Assistant is installed.
ClassMethod IsConfigured() As %Boolean
{
	set sim = $get(^SC.Workbench.AI.Refresh("simulate", "configured"))
	quit:sim'="" +sim
	quit:'##class(%Dictionary.CompiledClass).%ExistsId("SC.Core.AI.Tasks.TaskScheduler") 0
	set n = 0
	try {
		set rs = ##class(%SQL.Statement).%ExecDirect(, "SELECT COUNT(*) AS n FROM SC_Core_AI_Data.Credentials WHERE enabled = 1")
		set:rs.%Next() n = rs.%Get("n")
	} catch {
		set n = 0
	}
	quit n>0
}

/// A refresh job holds the lock. The probe never waits and releases at once, even inside a transaction.
ClassMethod IsRunning() As %Boolean
{
	lock +^SC.Workbench.AI.Refresh:0
	quit:'$test 1
	lock -^SC.Workbench.AI.Refresh#"I"
	quit 0
}

ClassMethod PendingCount() As %Integer
{
	set n = 0
	try {
		set rs = ##class(%SQL.Statement).%ExecDirect(, "SELECT COUNT(*) AS n FROM SC_Workbench_AI.ContextRefreshRequest WHERE state = 'pending'")
		set:rs.%Next() n = rs.%Get("n")
	} catch {
		set n = 0
	}
	quit n
}

ClassMethod LogNotConfigured(trigger As %String)
{
	set log = ##class(SC.Workbench.AI.ContextRefreshLog).%New()
	set log.triggers = trigger, log.requests = 1, log.startedAt = ..Now(), log.finishedAt = log.startedAt
	set log.outcome = "not-configured", log.outcomeText = "The SCO AI Assistant has no enabled credentials."
	do log.%Save()
}

ClassMethod CountRows(table As %String) As %Integer
{
	set n = ""
	try {
		set rs = ##class(%SQL.Statement).%ExecDirect(, "SELECT COUNT(*) AS n FROM "_table)
		set:rs.%Next() n = rs.%Get("n")
	} catch {
		set n = ""
	}
	quit n
}

/// The watcher (every minute): the SQL-source quiet rule, the hourly safety net, and restarting a refresh for requests a dead job left pending.
Method OnTask() As %Status
{
	try {
		do ##class(SC.Workbench.Integration.Batch).CloseQuiet()
		do ..SafetyNet()
		if (..PendingCount() > 0) && '..IsRunning() {
			job ##class(SC.Workbench.AI.ContextRefresh).Run()
		}
	} catch ex {
		return ex.AsStatus()
	}
	quit $$$OK
}

/// Hourly: request a refresh when SC_Data changed after the last successful refresh.
ClassMethod SafetyNet() As %String
{
	set last = $get(^SC.Workbench.AI.Refresh("safetyAt"))
	quit:(last'="")&&(##class(SC.Workbench.Integration.Batch).SecondsSince(last)<..#SAFETYINTERVAL) "skipped"
	set ^SC.Workbench.AI.Refresh("safetyAt") = ..Now()
	quit:'..IsConfigured() "not-configured"
	set since = $get(^SC.Workbench.AI.Refresh("lastOk"))
	set newest = ..NewestDataChange()
	quit:newest="" "no-data"
	quit:(since'="")&&('(newest]since)) "up-to-date"
	quit ..Request("safety-net", "SC_Data changed at "_newest_" UTC")
}

/// The newest lastUpdatedTime (UTC) across the SC_Data tables.
ClassMethod NewestDataChange() As %String
{
	set newest = ""
	try {
		set rs = ##class(%SQL.Statement).%ExecDirect(, "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = 'SC_Data' AND COLUMN_NAME = 'lastUpdatedTime'")
		while rs.%Next() {
			set t = rs.%Get("TABLE_NAME")
			continue:t'?1A.AN
			try {
				set r2 = ##class(%SQL.Statement).%ExecDirect(, "SELECT MAX(lastUpdatedTime) AS m FROM SC_Data."_t)
				if r2.%Next() {
					set m = r2.%Get("m")
					set:m]newest newest = m
				}
			} catch {
				set m = ""
			}
		}
	} catch {
		set newest = newest
	}
	quit newest
}

/// The %SYS.Task name of the watcher in this namespace.
ClassMethod TaskItemName() As %String
{
	quit $namespace_"_WorkbenchAIContextRefresh"
}

/// Create or update the every-minute watcher task in this namespace (an admin's Suspended setting is kept).
/// Returns JSON {"ok":1,"taskId":…,"created":0|1,"name":…} or {"ok":0,"error":…}.
ClassMethod EnsureTask(runAsUser As %String = "") As %String
{
	set out = {"ok": 0}
	try {
		set ns = $namespace, name = ..TaskItemName(), id = ""
		&sql(SELECT ID INTO :id FROM %SYS.Task WHERE NameSpace = :ns AND Name = :name)
		if SQLCODE<0 {
			$$$ThrowStatus($$$ERROR($$$GeneralError, "Reading %SYS.Task failed: SQLCODE "_SQLCODE))
		}
		set created = (SQLCODE = 100)
		set task = $select(created: ##class(%SYS.Task).%New(), 1: ##class(%SYS.Task).%OpenId(id))
		if '$isobject(task) {
			$$$ThrowStatus($$$ERROR($$$GeneralError, "Cannot open task "_id))
		}
		set task.Name = name
		set task.Description = "SCO Workbench: refresh the SCO AI context after SQL-source data integrations go quiet, and hourly when data changed."
		set task.NameSpace = ns
		set task.TaskClass = "SC.Workbench.AI.ContextRefresh"
		set task.RunAsUser = $select(runAsUser'="": runAsUser, 1: $username)
		set task.TimePeriod = 0, task.TimePeriodEvery = 1
		set task.DailyFrequency = 1, task.DailyFrequencyTime = 0, task.DailyIncrement = 1
		set task.DailyStartTime = 0, task.DailyEndTime = 86399
		set:created task.StartDate = +$horolog
		$$$ThrowOnError(task.%Save())
		set:$get(^SC.Workbench.AI.Refresh("lastOk"))="" ^SC.Workbench.AI.Refresh("lastOk") = ..Now()
		set out = {"ok": 1, "taskId": (task.%Id()), "created": (created), "name": (name), "suspended": (task.Suspended)}
	} catch ex {
		set out = {"ok": 0, "error": ($system.Status.GetErrorText(ex.AsStatus()))}
	}
	quit out.%ToJSON()
}

/// Delete the watcher task of this namespace. Returns JSON {"ok":1,"deleted":0|1} or {"ok":0,"error":…}.
ClassMethod RemoveTask() As %String
{
	set out = {"ok": 0}
	try {
		set ns = $namespace, name = ..TaskItemName(), id = ""
		&sql(SELECT ID INTO :id FROM %SYS.Task WHERE NameSpace = :ns AND Name = :name)
		set deleted = 0
		if SQLCODE=0 {
			$$$ThrowOnError(##class(%SYS.Task).%DeleteId(id))
			set deleted = 1
		}
		set out = {"ok": 1, "deleted": (deleted)}
	} catch ex {
		set out = {"ok": 0, "error": ($system.Status.GetErrorText(ex.AsStatus()))}
	}
	quit out.%ToJSON()
}

/// JSON for the status endpoint: configured, running, pending triggers, the last log rows and the watcher task.
ClassMethod StatusJson(recent As %Integer = 5) As %String
{
	set out = {"configured": (..IsConfigured()), "running": (..IsRunning()), "pending": [], "recent": [], "task": null}
	try {
		set rs = ##class(%SQL.Statement).%ExecDirect(, "SELECT triggerName FROM SC_Workbench_AI.ContextRefreshRequest WHERE state = 'pending' ORDER BY ID")
		while rs.%Next() {
			do out.pending.%Push(rs.%Get("triggerName"))
		}
		set rs = ##class(%SQL.Statement).%ExecDirect(, "SELECT TOP ? ID, triggers, startedAt, finishedAt, outcome, outcomeText, waitedSeconds, ddlRows, nerRows FROM SC_Workbench_AI.ContextRefreshLog ORDER BY ID DESC", +recent)
		while rs.%Next() {
			set row = {"id": (rs.%Get("ID")), "triggers": (rs.%Get("triggers")), "startedAt": (rs.%Get("startedAt")), "finishedAt": (rs.%Get("finishedAt"))}
			set row.outcome = rs.%Get("outcome"), row.outcomeText = rs.%Get("outcomeText"), row.waitedSeconds = rs.%Get("waitedSeconds")
			set row.ddlRows = rs.%Get("ddlRows"), row.nerRows = rs.%Get("nerRows")
			do out.recent.%Push(row)
		}
		set ns = $namespace, name = ..TaskItemName(), id = "", suspended = ""
		&sql(SELECT ID, Suspended INTO :id, :suspended FROM %SYS.Task WHERE NameSpace = :ns AND Name = :name)
		set:SQLCODE=0 out.task = {"id": (id), "suspended": (suspended)}
	} catch ex {
		set out.error = $system.Status.GetErrorText(ex.AsStatus())
	}
	quit out.%ToJSON()
}

/// Test seam (the Workbench integration suite only): key configured | refresh | scoTaskUntil; an empty value removes it.
ClassMethod Simulate(key As %String, value As %String = "") As %String
{
	quit:(",configured,refresh,scoTaskUntil,")'[(","_key_",") "unknown key"
	if value="" {
		kill ^SC.Workbench.AI.Refresh("simulate", key)
	} else {
		set ^SC.Workbench.AI.Refresh("simulate", key) = value
	}
	quit "ok"
}

ClassMethod Now() As %String
{
	quit $zdatetime($ztimestamp, 3, 1, 3)
}

}
`;

const ENTITY_SEARCH_SOURCE = String.raw`/// Lookup in SCO's named-entity (NER) index with the same embedding search as the SCO AI Assistant's
/// ContextRetriever (SCOIRISVector.similarity_search: k = 15, threshold 0.3), returning the score as well (design §10.2.2).
/// Installed by the SCO Workbench; do not edit.
Class SC.Workbench.AI.EntitySearch
{

Parameter WBVERSION = 1;

/// termsJson: a JSON array of strings. table / column: optional metadata filters (e.g. SC_Data.Supplier / name).
/// Returns JSON {"ok":true,"results":[{"term","table","column","value","score"}]} or {"ok":false,"reason","message"}.
/// reason: bad-request | not-installed | not-configured | embedding-failed | query-failed. Secrets never appear in the result.
ClassMethod Search(termsJson As %String, table As %String = "", column As %String = "", k As %Integer = 15, threshold As %Numeric = 0.3, username As %String = "") As %String [ Language = python ]
{
    import json
    import iris

    def failure(reason, message):
        return json.dumps({"ok": False, "reason": reason, "message": message})

    try:
        raw = json.loads(termsJson)
        if not isinstance(raw, list):
            raise ValueError("not a list")
        terms = [t.strip() for t in raw if isinstance(t, str) and t.strip()]
    except Exception:
        return failure("bad-request", "terms must be a JSON array of strings.")
    if not terms:
        return json.dumps({"ok": True, "results": []})
    try:
        from isc_sc_ai.assistant.configs import SCOOpenAICredentialsLoader
        from isc_sc_ai.multi_agent_orchestrator.configs import VendorType, EMBEDDING_MODEL_NAME
        from langchain_openai import OpenAIEmbeddings, AzureOpenAIEmbeddings
    except Exception:
        return failure("not-installed", "The SCO AI Assistant is not installed.")
    try:
        creds = SCOOpenAICredentialsLoader().load()
    except Exception:
        return failure("not-configured", "The SCO AI Assistant has no enabled credentials.")
    try:
        if creds.vendor == VendorType.AZURE:
            dep = creds.embedding_deployment
            emb = AzureOpenAIEmbeddings(model=EMBEDDING_MODEL_NAME, api_key=dep.api_key, azure_deployment=dep.name, azure_endpoint=dep.api_endpoint, timeout=20, max_retries=1)
        elif creds.vendor == VendorType.OPENAI:
            emb = OpenAIEmbeddings(model=EMBEDDING_MODEL_NAME, api_key=creds.api_key, timeout=20, max_retries=1)
        else:
            return failure("not-configured", "Unsupported AI vendor.")
        vectors = emb.embed_documents(terms)
    except Exception as e:
        return failure("embedding-failed", "Embedding the terms failed (" + type(e).__name__ + ").")
    try:
        user = username or iris.system.Process.UserName()
        sql = "SELECT TOP ? document, metadata, VECTOR_DOT_PRODUCT(embedding, TO_VECTOR(?,double)) AS score FROM SC_Core_AI_Vector.NER "
        sql += "WHERE VECTOR_DOT_PRODUCT(embedding, TO_VECTOR(?,double)) > ? AND (isSystem = 1 OR userName = ?)"
        fparams = []
        for key, value in (("table", table), ("column", column)):
            if value:
                sql += " AND metadata LIKE ?"
                fparams.append("%" + json.dumps({key: value})[1:-1] + "%")
        sql += " ORDER BY VECTOR_DOT_PRODUCT(embedding, TO_VECTOR(?,double)) DESC"
        stmt = iris.sql.prepare(sql)
        results = []
        for term, vec in zip(terms, vectors):
            v = str(vec)
            for row in stmt.execute(int(k), v, v, float(threshold), user, *fparams, v):
                try:
                    meta = json.loads(str(row[1]))
                except Exception:
                    meta = {}
                results.append({"term": term, "table": meta.get("table", ""), "column": meta.get("column", ""), "value": row[0], "score": round(float(row[2]), 4)})
        return json.dumps({"ok": True, "results": results})
    except Exception as e:
        return failure("query-failed", "The NER query failed (" + type(e).__name__ + ").")
}

}
`;

const GENERATE_SOURCE = String.raw`/// Runs one SCO AI Assistant request (SC.Core.AI.API.AssistantAPIImpl.RunAIAssistant) in a background job, so the
/// Workbench backend can poll it with a timeout (design §9.3). Stateless: an empty history and a throwaway session uid;
/// nothing is stored in SCO's chat history, and the tracing spans are dropped. Each request runs in its own process,
/// so the per-call tracing setup never accumulates (AJ1).
/// Installed by the SCO Workbench; do not edit.
Class SC.Workbench.AI.Generate
{

Parameter WBVERSION = 1;

/// Characters per result chunk.
Parameter CHUNK = 30000;

/// Start a request; returns its ticket.
ClassMethod Submit(question As %String) As %String
{
	set ticket = $increment(^SC.Workbench.AI.Generate)
	kill:ticket>50 ^SC.Workbench.AI.Generate(ticket - 50)
	set ^SC.Workbench.AI.Generate(ticket, "q") = question
	set ^SC.Workbench.AI.Generate(ticket) = $listbuild("running", ..Now(), 0)
	job ..Worker(ticket)
	set ^SC.Workbench.AI.Generate(ticket, "pid") = $zchild
	quit ticket
}

ClassMethod Worker(ticket As %String)
{
	set state = "failed", text = ""
	try {
		set question = $get(^SC.Workbench.AI.Generate(ticket, "q"))
		set uid = "wb-"_$system.Util.CreateGUID()
		set req = {"question": (question), "sessionUid": (uid), "additionalContext": ""}
		set ses = {"uid": (uid), "username": ($username), "messages": []}
		set raw = $classmethod("SC.Core.AI.API.AssistantAPIImpl", "RunAIAssistant", req.%ToJSON(), ses.%ToJSON())
		set env = ##class(%DynamicObject).%FromJSON(raw)
		set response = env.%Get("response")
		set text = $select($isobject(response): response.%ToJSON(), 1: raw)
		set state = "done"
	} catch ex {
		set text = {"Status": "Error", "Message": ($system.Status.GetErrorText(ex.AsStatus()))}.%ToJSON()
		set state = "failed"
	}
	set n = 0
	for i = 1:..#CHUNK:$length(text) {
		set n = n + 1
		set ^SC.Workbench.AI.Generate(ticket, "r", n) = $extract(text, i, i + ..#CHUNK - 1)
	}
	set ^SC.Workbench.AI.Generate(ticket) = $listbuild(state, ..Now(), n)
}

/// JSON {"state":"running|done|failed|unknown","chunks":n,"alive":0|1}.
ClassMethod Poll(ticket As %String) As %String
{
	set r = $get(^SC.Workbench.AI.Generate(ticket))
	quit:r="" {"state": "unknown", "chunks": 0, "alive": 0}.%ToJSON()
	set pid = $get(^SC.Workbench.AI.Generate(ticket, "pid"))
	set alive = (pid'="")&&($data(^$JOB(pid))>0)
	quit {"state": ($list(r, 1)), "chunks": ($list(r, 3)), "alive": (alive)}.%ToJSON()
}

ClassMethod Chunk(ticket As %String, n As %Integer) As %String
{
	quit $get(^SC.Workbench.AI.Generate(ticket, "r", n))
}

/// Stop a running request (its job is terminated) and forget it.
ClassMethod Cancel(ticket As %String) As %Boolean
{
	set pid = $get(^SC.Workbench.AI.Generate(ticket, "pid")), stopped = 0
	if (pid'="")&&($list($get(^SC.Workbench.AI.Generate(ticket), $listbuild("")), 1)="running") {
		set:$data(^$JOB(pid)) stopped = $system.Process.Terminate(pid)
	}
	kill ^SC.Workbench.AI.Generate(ticket)
	quit stopped
}

ClassMethod Forget(ticket As %String)
{
	kill ^SC.Workbench.AI.Generate(ticket)
}

ClassMethod Now() As %String
{
	quit $zdatetime($ztimestamp, 3, 1, 3)
}

}
`;

/** The AI system classes, in compile order (ContextRefresh uses Batch, the request and log). */
export const AI_SYSTEM_CLASSES: ReadonlyArray<{ name: string; source: string }> = [
  { name: BATCH_CLASS, source: BATCH_SOURCE },
  { name: REFRESH_REQUEST_CLASS, source: REFRESH_REQUEST_SOURCE },
  { name: REFRESH_LOG_CLASS, source: REFRESH_LOG_SOURCE },
  { name: REFRESH_CLASS, source: REFRESH_SOURCE },
  { name: ENTITY_SEARCH_CLASS, source: ENTITY_SEARCH_SOURCE },
  { name: GENERATE_CLASS, source: GENERATE_SOURCE },
];
