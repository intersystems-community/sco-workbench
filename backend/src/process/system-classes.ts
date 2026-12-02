/**
 * The SCO Workbench system classes the generated issue-analysis BPLs run on
 * (design §11.2–11.3). They are compiled once per SCO instance by the deploy
 * executor (`installSystemClasses`) and versioned with WBVERSION; a release that
 * changes them raises SYSTEM_VERSION and the plan offers an upgrade (§12.6).
 * Compatibility rule: properties are only ever added, never removed or retyped.
 *
 * Every behaviour here was verified on SCO 1.7.3 / IRIS 2025.2 (2026-10-15):
 * the BPL calls one method per activity; the frozen SQL runs through
 * %SQL.Statement with bound parameters in ODBC mode; RunStep rows are visible
 * while the run is still going; Finalise/Fail set the final status so SCO's
 * completion detector and timeout skip the row. `Execute` is also what the
 * backend's preview calls (over the Native SDK), so a preview computes exactly
 * what a run computes — Atelier SQL cannot, because it renders a NULL number as 0.
 *
 * SC.Workbench.BP.Admin exists because Ens.Director cannot stop a running job
 * when driven over the Native SDK (the SDK process is inside a transaction, so
 * its LOCK - is deferred — SC-2718). The executor submits enable/disable to a
 * background IRIS job instead and polls the result.
 */
import type { NativeClient } from '../iris/native-client.js';
import type { SqlQuerier } from '../iris/schema-ops.js';
import { AI_SYSTEM_CLASSES } from './system-classes-ai.js';

/** The system-class version this Workbench release requires. */
export const SYSTEM_VERSION = 5;

export interface SystemClass {
  name: string;
  source: string;
}

export const ISSUE_CONTEXT_CLASS = 'SC.Workbench.BP.IssueContext';
export const RUN_STEP_CLASS = 'SC.Workbench.BP.RunStep';
export const ADMIN_CLASS = 'SC.Workbench.BP.Admin';
/** SQL table of RunStep. */
export const RUN_STEP_TABLE = 'SC_Workbench_BP.RunStep';

const RUN_STEP_SOURCE = String.raw`/// One step of an SCO Workbench analysis run. Written in-process by SC.Workbench.BP.IssueContext.
/// Installed by the SCO Workbench; do not edit.
Class SC.Workbench.BP.RunStep Extends %Persistent
{

Parameter WBVERSION = 5;

/// IssueAnalysis %ID.
Property analysisId As %Integer [ Required ];

Property issueUid As %String(MAXLEN = 256);

Property processName As %String(MAXLEN = 64);

/// Process revision that ran.
Property rev As %Integer;

/// load | n2 | finalise | undetermined:n2 | nomatch:n3 | error
Property nodeId As %String(MAXLEN = 64);

Property kind As %String(VALUELIST = ",system,decision,workflow,leaf,outcome,error");

Property label As %String(MAXLEN = 300);

Property status As %String(VALUELIST = ",running,waiting,done,undetermined,cancelled,failed");

/// UTC.
Property startedAt As %TimeStamp;

/// UTC.
Property endedAt As %TimeStamp;

Property durationMs As %Integer;

/// JSON: SQL text(s) with parameter sources and values, or request ids.
Property inputJson As %String(MAXLEN = 32000);

/// JSON: value, clause values, outputs, evidence rows, SQL error, or recommendation.
Property outputJson As %String(MAXLEN = 32000);

Index analysisIdx On analysisId;

Index processIdx On (processName, startedAt);

/// Delete rows older than the given number of days. Not scheduled: rows are kept indefinitely. For a future admin action.
ClassMethod Purge(days As %Integer = 30) As %Integer
{
	set now = $ztimestamp
	set cutoff = $zdatetime(($piece(now, ",", 1) - days)_","_($piece(now, ",", 2) \ 1), 3)
	&sql(DELETE FROM SC_Workbench_BP.RunStep WHERE startedAt < :cutoff)
	quit $select(SQLCODE = 0: %ROWCOUNT, 1: 0)
}

}
`;

const ISSUE_CONTEXT_SOURCE = String.raw`Include Ensemble

/// SCO Workbench system steps for generated issue-analysis business processes.
/// Installed by the SCO Workbench; do not edit (changes are overwritten on upgrade).
/// Works around sc-framework 1.7.3 issues: never assigns issueId (its setter is
/// broken), opens the exact analysis row the router created, saves only the
/// analysis and checks the save, and sets the final status itself.
/// Properties may be added in later versions, never removed or retyped.
Class SC.Workbench.BP.IssueContext Extends SC.Core.BP.IssueContext
{

Parameter WBVERSION = 5;

/// Recommendation text of the Undetermined outcome.
Parameter UNDETERMINED = "Undetermined: review manually";

/// Recommendation text of the No-rule-matched outcome.
Parameter NOMATCH = "No rule matched: review manually";

/// The issue's impacted object (any SCO data class).
Property impacted As %Persistent;

/// The running BPL class, whose XData WorkbenchSpec describes the nodes.
Property bplClass As %String(MAXLEN = 256);

/// XData WorkbenchSpec of the running BPL class (JSON).
Property spec As %String(MAXLEN = "");

/// Deployed revision.
Property rev As %Integer;

Property runAnalysisId As %Integer;

Property runIssueUid As %String(MAXLEN = 256);

Property runProcess As %String(MAXLEN = 64);

/// The run's clock, bound wherever the frozen SQL said GETDATE().
Property runNow As %String(MAXLEN = 30);

/// $ZHOROLOG when the run started, for the duration summary.
Property runStartedZh As %String(MAXLEN = 30);

Property runSteps As %Integer [ InitialExpression = 0 ];

/// Values of nodes that already ran, by node id.
Property resultsJson As %String(MAXLEN = 32000);

/// Named outputs of nodes that already ran, by node id then output name.
Property outputsJson As %String(MAXLEN = 32000);

/// Recommendation reached.
Property outcome As %String(MAXLEN = 128);

/// Leaf id, or undetermined:nX / nomatch:nX.
Property outcomeNode As %String(MAXLEN = 64);

Property decisionPath As %String(MAXLEN = 2000);

/// The RunStep row still in status running, so a failure can close it.
Property openStep As %String(MAXLEN = 32);

/// The option a person chose on the workflow task (the <call>'s response sets it): A, B, …;
/// "" or "Cancelled" when the task was cancelled (a re-run or Close).
Property wfChoice As %String(MAXLEN = 64);

/// The workflow node this run waits on, and its RunStep row.
Property wfNode As %String(MAXLEN = 64);

Property wfStep As %String(MAXLEN = 32);

/// The run reached a workflow node; cancelled: its task was cancelled, so SCO's terminated stays.
Property wfAsked As %Boolean [ InitialExpression = 0 ];

Property wfCancelled As %Boolean [ InitialExpression = 0 ];

/// Why the run stopped at a workflow node: "" (cancelled: re-run or closed) or "closed" (SCO
/// closed the issue while the decision was being taken).
Property wfReason As %String(MAXLEN = 64);

/// System step 1. Opens the analysis row the router created (by request.issueAnalysisId),
/// loads the issue and its impacted record, checks the bound type and fixes the run's clock.
/// Never assigns ..issueId.
Method Load(request As SC.Core.BP.Message.IssueAnalysisRequest, bplClass As %String)
{
	set ..runAnalysisId = request.issueAnalysisId, ..runIssueUid = request.issueId, ..runProcess = request.targetProcess
	set ..bplClass = bplClass, ..runStartedZh = $zhorolog
	// Same local clock GETDATE() would use, captured once for every query of the run.
	set ..runNow = $zdatetime($horolog, 3)
	set ..resultsJson = "{}", ..outputsJson = "{}", ..decisionPath = ""
	set ..analysis = ##class(SC.Core.Data.Internal.IssueAnalysis).%OpenId(request.issueAnalysisId)
	if '$isobject(..analysis) { throw ..Err("Issue analysis "_request.issueAnalysisId_" not found") }
	set xd = ##class(%Dictionary.CompiledXData).%OpenId(bplClass_"||WorkbenchSpec")
	if '$isobject(xd) { throw ..Err("Process class "_bplClass_" has no WorkbenchSpec") }
	set spec = {}.%FromJSON(xd.Data)
	set ..spec = spec.%ToJSON(), ..rev = spec.rev
	set ..decisionPath = "v"_..rev_" · "
	set step = ..StepBegin("load", "system", "Load issue and analysis", {"issueUid": (request.issueId), "issueAnalysisId": (request.issueAnalysisId), "runNow": (..runNow)})
	set ..issue = ##class(SC.Core.Util.ScObjectUtil).getObjectByUid("Issue", request.issueId)
	if '$isobject(..issue) { throw ..Err("Issue "_request.issueId_" not found") }
	set ..analysis.processName = request.targetProcess
	if ..issue.impactedObjectType '= spec.bindingType {
		throw ..Err("This process analyses "_spec.bindingType_" issues; issue "_request.issueId_" is about '"_..issue.impactedObjectType_"'")
	}
	set ..impacted = ..getImpactedObject()
	if '$isobject(..impacted) { throw ..Err("Impacted "_spec.bindingType_" "_..issue.impactedObjectId_" not found") }
	do ..StepEnd(step, "done", {"impactedType": (..issue.impactedObjectType), "impactedUid": (..issue.impactedObjectId)})
}

/// Decision step: run the node's frozen SQL (or its clauses) with bound parameters, map the
/// value, run its named outputs and evidence, and record the step.
/// Returns "yes"/"no", a number, a label, or "" (undetermined).
Method QueryNode(nodeId As %String) As %String
{
	set n = ..Node(nodeId)
	set step = ..StepBegin(nodeId, "decision", n.label, ..DescribeNode(n), "running query")
	set detail = {}
	set value = ..Evaluate(nodeId, n, detail)
	set detail.value = value
	do ..RecordResult(nodeId, value)
	do ..RunOutputs(nodeId, n, detail)
	do ..RunEvidence(nodeId, n, detail)
	do ..StepEnd(step, $select(value = "": "undetermined", 1: "done"), detail)
	set ..decisionPath = ..decisionPath_"["_nodeId_" "_n.label_"] "_$select(value = "": "undetermined", 1: value)_"; "
	quit value
}

/// Outcome: the leaf's recommendation text.
Method Recommend(nodeId As %String)
{
	set n = ..Node(nodeId)
	set ..outcome = $extract(n.text, 1, 128), ..outcomeNode = nodeId
	do ..Outcome(nodeId, "leaf", n.text)
}

/// Outcome: the decision returned no usable value.
Method Undetermined(nodeId As %String)
{
	set ..outcome = ..#UNDETERMINED, ..outcomeNode = "undetermined:"_nodeId
	do ..Outcome(..outcomeNode, "outcome", ..#UNDETERMINED)
}

/// Outcome: a switch value matched no branch.
Method NoRuleMatched(nodeId As %String)
{
	set ..outcome = ..#NOMATCH, ..outcomeNode = "nomatch:"_nodeId
	do ..Outcome(..outcomeNode, "outcome", ..#NOMATCH)
}

/// System step 2. Saves only the analysis, checks the save, and sets the final status itself,
/// so SCO's completion detector and timeout skip this row. Never saves the issue.
Method Finalise()
{
	// A cancelled task: SCO marked the analysis terminated; that stays.
	quit:..wfCancelled
	set step = ..StepBegin("finalise", "system", "Save recommendation", {"outcomeNode": (..outcomeNode)}, "saving")
	set ..analysis.recommendation = $extract(..outcome, 1, 128)
	set ..analysis.supportingData = $extract(..decisionPath, 1, 512)
	set ..analysis.statusMessage = $extract("Completed · v"_..rev_" · "_..runSteps_" steps · "_..ElapsedMs()_" ms", 1, 1024)
	set ..analysis.status = ..analysis.#STATUSCOMPLETED
	set sc = ..analysis.%Save()
	if $$$ISERR(sc) { throw ##class(%Exception.StatusException).CreateFromStatus(sc) }
	// After a decision SCO leaves the issue in "workflow action triggered"; like any other run
	// the issue stays open with its recommendation (the user closes it).
	if ..wfAsked && $isobject(..issue) {
		do ..issue.%Reload()
		if ..issue.status '= ..issue.#STATUSCLOSED {
			set ..issue.status = ..issue.#STATUSOPEN
			set sc = ..issue.%Save()
			if $$$ISERR(sc) { throw ##class(%Exception.StatusException).CreateFromStatus(sc) }
		}
	}
	do ..StepEnd(step, "done", {"recommendation": (..analysis.recommendation), "supportingData": (..analysis.supportingData)})
}

/// Workflow step 1, before the task is sent: open the node's step. The decision is taken through
/// IRIS Workflow itself (Admin.Decide, or the workflow inbox), not SCO's issue workflow, so no
/// action scenarios are registered (design 2026-11-02 §4).
Method AskBegin(nodeId As %String)
{
	set n = ..Node(nodeId)
	set ..wfNode = nodeId, ..wfChoice = "", ..wfReason = "", ..wfAsked = 1
	set ..wfStep = ..StepBegin(nodeId, "workflow", n.label, {"task": (n.text), "options": (n.options)}, "sending the task")
}

/// The task's subject: what the person decides.
Method TaskSubject(nodeId As %String) As %String
{
	quit $extract(..Node(nodeId).text, 1, 255)
}

/// The task's message: the issue, the decisions so far, and the options.
Method TaskMessage(nodeId As %String) As %String
{
	set n = ..Node(nodeId), nl = $char(13, 10)
	set msg = "Issue "_..runIssueUid_": "_..issue.description_nl_..issue.impactedObjectType_" "_..issue.impactedObjectId_nl
	set path = $piece(..decisionPath, " · ", 2, *)
	set:path'="" msg = msg_"So far: "_path_nl
	set msg = msg_nl_"Options:"
	set it = n.options.%GetIterator()
	while it.%GetNext(, .o) { set msg = msg_nl_o.key_": "_o.text }
	quit $extract(msg, 1, 30000)
}

/// The task's actions: the option keys, "A,B,C".
Method TaskActions(nodeId As %String) As %String
{
	set keys = "", it = ..Node(nodeId).options.%GetIterator()
	while it.%GetNext(, .o) { set keys = keys_$select(keys = "": "", 1: ",")_o.key }
	quit keys
}

/// The user tasks are assigned to: the SCO account the Workbench connects as (Admin.EnsureWorkflow).
ClassMethod TaskUser() As %String
{
	quit $get(^SC.Workbench.Workflow("user"))
}

/// Workflow step 2, after the task is sent: link it to the analysis as SCO's own detector does
/// (workflowId; analysis and issue in "workflow"), at once rather than within a minute, so the
/// Workbench can offer the choice and SCO's one-hour timeout never applies.
Method AskWaiting(nodeId As %String, sessionId As %String, source As %String)
{
	set taskId = ""
	for i = 1:1:60 {
		// Open tasks only: an earlier workflow node of the same run has an answered one.
		set rs = ##class(%SQL.Statement).%ExecDirect(, "SELECT ID FROM EnsLib_Workflow.TaskResponse WHERE TaskStatus_SessionId = ? AND TaskStatus_Source = ? AND TaskStatus_IsComplete = 0 ORDER BY ID DESC", sessionId, source)
		if rs.%Next() { set taskId = rs.ID  quit }
		hang 0.5
	}
	set n = ..Node(nodeId)
	if taskId = "" {
		// SCO's detector links it later (it runs every minute).
		$$$LOGWARNING("SCO Workbench process "_..runProcess_": the workflow task of "_nodeId_" was not found within 30 s")
	} else {
		set ..analysis.workflowId = taskId, ..analysis.status = ..analysis.#STATUSWORKFLOW
	}
	set ..analysis.statusMessage = $extract("Waiting for a decision on "_nodeId_" · "_n.label, 1, 1024)
	set ..analysis.supportingData = $extract(..decisionPath, 1, 512)
	set sc = ..analysis.%Save()
	if $$$ISERR(sc) { throw ##class(%Exception.StatusException).CreateFromStatus(sc) }
	if taskId '= "" {
		do ..issue.%Reload()
		set ..issue.status = ..issue.#STATUSWORKFLOW
		set sc = ..issue.%Save()
		if $$$ISERR(sc) { throw ##class(%Exception.StatusException).CreateFromStatus(sc) }
	}
	do ..StepMark(..wfStep, "waiting", {"taskId": (taskId)})
}

/// Workflow step 3, after the person chose (Admin.Decide or the workflow inbox): no wait for
/// anyone. The run is running again at once, so SCO's clean-up job never finds the analysis in
/// "workflow" with an answered task (it would close the issue), and the issue is open again.
/// A cancelled task (re-run or Close), or an issue SCO closed meanwhile, ends the run.
Method AskEnd(nodeId As %String)
{
	set choice = ..wfChoice
	do ..analysis.%Reload()
	do ..issue.%Reload()
	if (choice = "") || (choice = "Cancelled") || (..analysis.status = ..analysis.#STATUSTERMINATED) {
		set ..wfChoice = ""
		quit
	}
	if ..issue.status = ..issue.#STATUSCLOSED {
		set ..wfChoice = "", ..wfReason = "closed"
		quit
	}
	set n = ..Node(nodeId), text = "", who = ""
	set it = n.options.%GetIterator()
	while it.%GetNext(, .o) { set:o.key=choice text = o.text }
	if ..analysis.workflowId '= "" {
		set rs = ##class(%SQL.Statement).%ExecDirect(, "SELECT %UserName AS who FROM EnsLib_Workflow.TaskResponse WHERE ID = ?", ..analysis.workflowId)
		set:rs.%Next() who = rs.who
		// Decided through the Workbench (Admin.Decide): the task itself records no user.
		set:who="" who = $get(^SC.Workbench.Workflow("decidedBy", ..analysis.workflowId))
		kill ^SC.Workbench.Workflow("decidedBy", ..analysis.workflowId)
	}
	set ..analysis.status = ..analysis.#STATUSRUNNINGCUSTOMBP
	set ..analysis.statusMessage = $extract("Decided "_nodeId_": "_choice_$select(text '= "": " · "_text, 1: "")_$select(who '= "": " ("_who_")", 1: ""), 1, 1024)
	set sc = ..analysis.%Save()
	if $$$ISERR(sc) { throw ##class(%Exception.StatusException).CreateFromStatus(sc) }
	if ..issue.status = ..issue.#STATUSWORKFLOW {
		set ..issue.status = ..issue.#STATUSOPEN
		set sc = ..issue.%Save()
		if $$$ISERR(sc) { throw ##class(%Exception.StatusException).CreateFromStatus(sc) }
	}
	do ..RecordResult(nodeId, choice)
	do ..StepEnd(..wfStep, "done", {"value": (choice), "option": (text), "decidedBy": (who)})
	set ..decisionPath = ..decisionPath_"["_nodeId_" "_n.label_"] "_choice_"; "
}

/// Outcome: the workflow task was cancelled (the issue was re-run or closed). The run ends
/// without a recommendation, and Finalise leaves SCO's terminated analysis alone.
Method WorkflowCancelled(nodeId As %String)
{
	set ..wfCancelled = 1, ..outcomeNode = "cancelled:"_nodeId
	do ..StepEnd(..wfStep, "cancelled", $select(..wfReason = "closed": {"reason": "closed"}, 1: {}))
	set ..decisionPath = ..decisionPath_"["_nodeId_"] "_$select(..wfReason = "closed": "issue closed by SCO", 1: "cancelled")
}

/// System step 3 (catchall). Records our own error text and marks the analysis failed.
Method Fail()
{
	set msg = ..ErrorText(..%LastError)
	$$$LOGERROR("SCO Workbench process "_..runProcess_" failed for issue "_..runIssueUid_": "_msg)
	do:..openStep'="" ..StepEnd(..openStep, "failed", {"error": (msg)})
	set step = ..StepBegin("error", "error", "Analysis failed", {})
	do ..StepEnd(step, "failed", {"error": (msg)})
	quit:'$isobject(..analysis)
	set ..analysis.status = ..analysis.#STATUSFAILED
	set ..analysis.statusMessage = $extract(msg, 1, 1024)
	set ..analysis.supportingData = $extract(..decisionPath, 1, 512)
	set sc = ..analysis.%Save()
	if $$$ISERR(sc) { $$$LOGERROR("SCO Workbench process "_..runProcess_": could not save the failed analysis: "_$system.Status.GetErrorText(sc)) }
}


/// One query, or a compound node's clauses combined by its rule.
Method Evaluate(nodeId As %String, n As %DynamicObject, detail As %DynamicObject) As %String [ Private ]
{
	if n.%IsDefined("clauses") {
		set detail.clauses = []
		set v = ..EvalExpr(nodeId, n.combine, n, {}, detail)
		quit $case(v, 1: "yes", 0: "no", : "")
	}
	set raw = ..RunScalar(nodeId, "answer", n.query, detail)
	quit ..MapValue(n.answerType, n.labels, +n.anyLabel, raw)
}

/// Kleene three-valued combination over clause numbers, evaluated left to right with
/// short-circuit: and stops at the first 0, or at the first 1. "" is undetermined.
Method EvalExpr(nodeId As %String, e, n As %DynamicObject, memo As %DynamicObject, detail As %DynamicObject) As %String [ Private ]
{
	if '$isobject(e) {
		quit:memo.%IsDefined(e) memo.%Get(e)
		set clause = n.clauses.%Get(e - 1)
		set cd = {"clause": (e), "text": (clause.text)}
		set raw = ..RunScalar(nodeId_".c"_e, "answer", clause.query, cd)
		set v = $case(..MapValue("boolean", "", 0, raw), "yes": 1, "no": 0, : "")
		set cd.value = v
		do detail.clauses.%Push(cd)
		do memo.%Set(e, v)
		quit v
	}
	if e.op = "not" {
		set v = ..EvalExpr(nodeId, e.arg, n, memo, detail)
		quit $select(v = "": "", 1: 'v)
	}
	set undetermined = 0, it = e.args.%GetIterator()
	while it.%GetNext(, .a) {
		set v = ..EvalExpr(nodeId, a, n, memo, detail)
		return:(e.op="and")&&(v=0) 0
		return:(e.op="or")&&(v=1) 1
		set:v="" undetermined = 1
	}
	quit $select(undetermined: "", e.op = "and": 1, 1: 0)
}

/// Map a raw SQL value by answer type. Mirrored by backend/src/process/value-mapping.ts.
ClassMethod MapValue(answerType As %String, labels As %DynamicArray = "", anyLabel As %Boolean = 0, raw As %String) As %String
{
	set:raw=$char(0) raw = ""
	if answerType = "boolean" {
		quit:'$isvalidnum(raw) ""
		quit $select(+raw = 1: "yes", +raw = 0: "no", 1: "")
	}
	if answerType = "number" {
		quit:'$isvalidnum(raw) ""
		quit ..CanonicalNumber(raw)
	}
	set v = $zstrip(raw, "<>W")
	quit:v="" ""
	if $isobject(labels) {
		set it = labels.%GetIterator()
		while it.%GetNext(, .label) {
			return:($zconvert(label,"U")=$zconvert(v,"U")) label
		}
	}
	quit $select(anyLabel: v, 1: "")
}

/// A number in the form JavaScript prints it (0.5, not .5), so values agree with the preview.
ClassMethod CanonicalNumber(raw As %String) As %String
{
	set s = +raw
	set:$extract(s)="." s = "0"_s
	set:$extract(s,1,2)="-." s = "-0"_$extract(s, 2, *)
	quit s
}

Method RecordResult(nodeId As %String, value As %String) [ Private ]
{
	set r = {}.%FromJSON(..resultsJson)
	do r.%Set(nodeId, value)
	set ..resultsJson = r.%ToJSON()
}

Method RunOutputs(nodeId As %String, n As %DynamicObject, detail As %DynamicObject) [ Private ]
{
	quit:'n.%IsDefined("outputs")
	set all = {}.%FromJSON(..outputsJson), mine = {}, it = n.outputs.%GetIterator()
	while it.%GetNext(, .o) {
		set v = ..RunScalar(nodeId, "output "_o.name, o, "")
		set:v=$char(0) v = ""
		do mine.%Set(o.name, v)
	}
	do all.%Set(nodeId, mine)
	set ..outputsJson = all.%ToJSON(), detail.outputs = mine
}

/// Evidence rows for the trace (at most 10). Best effort: never fails the run.
Method RunEvidence(nodeId As %String, n As %DynamicObject, detail As %DynamicObject) [ Private ]
{
	quit:'n.%IsDefined("evidence")
	try {
		set detail.evidence = ..RunRows(nodeId, "evidence", n.evidence, 10)
	} catch ex {
		set detail.evidenceError = ..ErrorText(ex.AsStatus())
	}
}


/// Run one frozen query and return its first column of its first row ("" when no row).
Method RunScalar(nodeId As %String, purpose As %String, frozen As %DynamicObject, detail) As %String [ Private ]
{
	set rows = ..RunRows(nodeId, purpose, frozen, 1, .columns)
	set raw = ""
	if rows.%Size() > 0, columns.%Size() > 0 {
		set raw = rows.%Get(0).%Get(columns.%Get(0))
	}
	if $isobject(detail) {
		set detail.raw = raw, detail.rows = rows.%Size()
	}
	quit raw
}

/// Execute a frozen query with its parameters bound in order. Values are never concatenated into
/// the SQL text. Returns up to max rows as objects; columns returns the column names.
Method RunRows(nodeId As %String, purpose As %String, frozen As %DynamicObject, max As %Integer, Output columns As %DynamicArray) As %DynamicArray [ Private ]
{
	kill args
	set args = frozen.params.%Size()
	for i = 1:1:args { set args(i) = ..ParamValue(frozen.params.%Get(i - 1)) }
	quit ..Execute(nodeId_$select(purpose="answer": "", 1: " "_purpose), frozen.sql, max, .columns, args...)
}

/// Shared by the run time and SCO Workbench previews: prepare, execute in ODBC mode, collect rows.
ClassMethod Execute(what As %String, sql As %String, max As %Integer, Output columns As %DynamicArray, args...) As %DynamicArray
{
	set columns = [], rows = []
	set sc = ..PrepareSelect(sql, .st)
	if $$$ISERR(sc) { throw ..Err(what_": query failed: "_..ErrorText(sc)) }
	set rs = st.%Execute(args...)
	if rs.%SQLCODE < 0 { throw ..Err(what_": query failed: SQLCODE "_rs.%SQLCODE_" "_rs.%Message) }
	set meta = rs.%GetMetadata().columns
	for i = 1:1:meta.Count() { do columns.%Push(meta.GetAt(i).colName) }
	while (rows.%Size() < max) && rs.%Next(.sc) {
		set row = {}
		for i = 1:1:meta.Count() {
			set v = rs.%GetData(i)
			do row.%Set(columns.%Get(i - 1), $select(v = $char(0): "", 1: v))
		}
		do rows.%Push(row)
	}
	if $$$ISERR(sc) { throw ..Err(what_": query failed: "_..ErrorText(sc)) }
	quit rows
}

/// Design-time preview for the SCO Workbench backend (over the Native SDK): the same execution path
/// as the run time. paramsJson is a JSON array of values in ? order. Returns JSON
/// {"ok":1,"columns":[…],"rows":[…],"ms":n} or {"ok":0,"error":"…"}.
ClassMethod PreviewJson(sql As %String, paramsJson As %String = "[]", max As %Integer = 10) As %String
{
	try {
		set p = {}.%FromJSON(paramsJson)
		kill args
		set args = p.%Size()
		for i = 1:1:args { set args(i) = p.%Get(i - 1) }
		set t0 = $zhorolog
		set rows = ..Execute("preview", sql, max, .columns, args...)
		return {"ok": 1, "columns": (columns), "rows": (rows), "ms": (($zhorolog - t0) * 1000 \ 1)}.%ToJSON()
	} catch ex {
		return {"ok": 0, "error": (..ErrorText(ex.AsStatus()))}.%ToJSON()
	}
}

/// Prepare in ODBC mode, and refuse anything but a query: the backend checks the SQL too,
/// but a statement that is not a SELECT must never run, whatever reached this class.
ClassMethod PrepareSelect(sql As %String, Output st As %SQL.Statement) As %Status
{
	set st = ##class(%SQL.Statement).%New()
	set st.%SelectMode = 1
	set sc = st.%Prepare(sql)
	quit:$$$ISERR(sc) sc
	if st.%Metadata.statementType '= 1 { quit $$$ERROR($$$GeneralError, "Only a SELECT statement may run (statement type "_st.%Metadata.statementType_").") }
	quit $$$OK
}

/// "" when the SQL prepares as a query, otherwise the error text. Used by the deploy plan.
ClassMethod PrepareError(sql As %String) As %String
{
	set sc = ..PrepareSelect(sql)
	quit $select($$$ISOK(sc): "", 1: ..ErrorText(sc))
}

/// impacted.<field> | issue.<field> | run.now | node:<id> | output:<id>.<name>
Method ParamValue(source As %DynamicObject) As %String
{
	set from = source.from
	quit:from="impacted" ..FieldValue(..impacted, source.field)
	quit:from="issue" ..FieldValue(..issue, source.field)
	quit:from="run" ..runNow
	quit:from="node" {}.%FromJSON(..resultsJson).%Get(source.nodeId)
	if from = "output" {
		set o = {}.%FromJSON(..outputsJson).%Get(source.nodeId)
		quit $select($isobject(o): o.%Get(source.name), 1: "")
	}
	throw ..Err("Unknown parameter source '"_from_"'")
}

/// One property as an ODBC-mode parameter: a reference binds its id, a datatype its ODBC
/// form (a %Date binds 2026-10-15, not its $horolog day number); a collection is refused.
ClassMethod FieldValue(obj As %Persistent, field As %String) As %String
{
	if '$isobject(obj) { throw ..Err("No record to read "_field_" from") }
	set cls = $classname(obj)
	quit:$system.CLS.IsMthd(cls, field_"GetObjectId") $method(obj, field_"GetObjectId")
	set v = $property(obj, field)
	if $isobject(v) { throw ..Err(field_" is a collection, which cannot be a query parameter") }
	quit:v="" ""
	quit:$system.CLS.IsMthd(cls, field_"LogicalToOdbc") $classmethod(cls, field_"LogicalToOdbc", v)
	quit v
}

Method ParamValues(frozen As %DynamicObject) As %DynamicArray [ Private ]
{
	set out = [], it = frozen.params.%GetIterator()
	while it.%GetNext(, .p) {
		set name = p.from_$case(p.from, "node": ":"_p.nodeId, "output": ":"_p.nodeId_"."_p.name, : "."_p.field)
		do out.%Push({"source": (name), "value": (..ParamValue(p))})
	}
	quit out
}

Method DescribeNode(n As %DynamicObject) As %DynamicObject [ Private ]
{
	if n.%IsDefined("clauses") {
		set out = {"clauses": []}, it = n.clauses.%GetIterator()
		while it.%GetNext(.i, .c) {
			do out.clauses.%Push({"clause": (i + 1), "text": (c.text), "sql": (c.query.sql), "params": (..ParamValues(c.query))})
		}
		quit out
	}
	quit {"sql": (n.query.sql), "params": (..ParamValues(n.query))}
}


Method Outcome(nodeId As %String, kind As %String, text As %String) [ Private ]
{
	set step = ..StepBegin(nodeId, kind, text, {})
	do ..StepEnd(step, "done", {"recommendation": (text)})
	set ..decisionPath = ..decisionPath_"→ "_text
}

/// Insert a RunStep row in status running and show the step on the analysis row.
/// Never throws: tracing must not break a run.
Method StepBegin(nodeId As %String, kind As %String, label As %String, input As %DynamicObject, activity As %String = "") As %String
{
	set id = ""
	try {
		set row = ##class(SC.Workbench.BP.RunStep).%New()
		set row.analysisId = ..runAnalysisId, row.issueUid = ..runIssueUid, row.processName = ..runProcess, row.rev = ..rev
		set row.nodeId = $extract(nodeId, 1, 64), row.kind = kind, row.label = $extract(label, 1, 300), row.status = "running"
		set row.startedAt = ..UtcNow(), row.inputJson = ..Cap(input)
		set sc = row.%Save()
		if $$$ISOK(sc) {
			set id = row.%Id(), ^||WorkbenchRunStep(id) = $zhorolog, ..openStep = id
		} else {
			$$$LOGWARNING("SCO Workbench: could not record step "_nodeId_": "_$system.Status.GetErrorText(sc))
		}
	} catch ex {
		$$$LOGWARNING("SCO Workbench: could not record step "_nodeId_": "_ex.DisplayString())
	}
	set ..runSteps = ..runSteps + 1
	if (kind = "decision") || (kind = "workflow") { do ..LiveStatus("Running "_nodeId_" · "_label_$select(activity '= "": " ("_activity_")", 1: "")) }
	quit id
}

Method StepEnd(id As %String, status As %String, result As %DynamicObject) [ Private ]
{
	quit:id=""
	try {
		set row = ##class(SC.Workbench.BP.RunStep).%OpenId(id)
		quit:'$isobject(row)
		set row.status = status, row.endedAt = ..UtcNow(), row.outputJson = ..Cap(result)
		// A workflow step resumes in another job, without this one's start time.
		set row.durationMs = $select($data(^||WorkbenchRunStep(id)): ($zhorolog - ^||WorkbenchRunStep(id)) * 1000 \ 1, row.startedAt '= "": ##class(%SYSTEM.SQL.Functions).DATEDIFF("ms", row.startedAt, row.endedAt), 1: "")
		kill ^||WorkbenchRunStep(id)
		set:..openStep=id ..openStep = ""
		set sc = row.%Save()
		if $$$ISERR(sc) { $$$LOGWARNING("SCO Workbench: could not finish step "_id_": "_$system.Status.GetErrorText(sc)) }
	} catch ex {
		$$$LOGWARNING("SCO Workbench: could not finish step "_id_": "_ex.DisplayString())
	}
}

/// Change an open step's status without ending it (a workflow step waits).
Method StepMark(id As %String, status As %String, result As %DynamicObject) [ Private ]
{
	quit:id=""
	try {
		set row = ##class(SC.Workbench.BP.RunStep).%OpenId(id)
		quit:'$isobject(row)
		set row.status = status, row.outputJson = ..Cap(result)
		set sc = row.%Save()
		if $$$ISERR(sc) { $$$LOGWARNING("SCO Workbench: could not update step "_id_": "_$system.Status.GetErrorText(sc)) }
	} catch ex {
		$$$LOGWARNING("SCO Workbench: could not update step "_id_": "_ex.DisplayString())
	}
}

/// Best effort: the current step on the analysis row, so any SCO API client sees live progress.
Method LiveStatus(text As %String) [ Private ]
{
	quit:'$isobject(..analysis)
	try {
		set ..analysis.statusMessage = $extract(text, 1, 1024)
		set ..analysis.supportingData = $extract(..decisionPath, 1, 512)
		set sc = ..analysis.%Save()
		if $$$ISERR(sc) { $$$LOGWARNING("SCO Workbench: live status not saved: "_$system.Status.GetErrorText(sc)) }
	} catch ex {
		$$$LOGWARNING("SCO Workbench: live status not saved: "_ex.DisplayString())
	}
}

/// JSON text for a RunStep column, within its 32000 limit: evidence rows are dropped first.
ClassMethod Cap(obj As %DynamicObject) As %String
{
	quit:'$isobject(obj) "{}"
	set json = obj.%ToJSON()
	quit:($length(json)<=32000) json
	if obj.%IsDefined("evidence") { do obj.%Remove("evidence")  set obj.evidenceTruncated = 1  set json = obj.%ToJSON() }
	quit:($length(json)<=32000) json
	quit {"truncated": 1, "head": ($extract(json, 1, 30000))}.%ToJSON()
}


Method Node(nodeId As %String) As %DynamicObject
{
	set n = {}.%FromJSON(..spec).nodes.%Get(nodeId)
	if '$isobject(n) { throw ..Err("Node "_nodeId_" is not in the process spec") }
	quit n
}

Method ElapsedMs() As %Integer [ Private ]
{
	quit:..runStartedZh="" 0
	set ms = ($zhorolog - ..runStartedZh) * 1000 \ 1
	quit $select(ms < 0: 0, 1: ms)
}

ClassMethod UtcNow() As %String
{
	quit $zdatetime($ztimestamp, 3, 1, 3)
}

ClassMethod Err(message As %String) As %Exception.StatusException
{
	quit ##class(%Exception.StatusException).CreateFromStatus($$$ERROR($$$GeneralError, message))
}

/// Status text without the "ERROR #5001: " prefix or the <THROW> wrapper a BPL adds around it.
ClassMethod ErrorText(sc As %Status) As %String
{
	set text = $system.Status.GetErrorText(sc)
	quit:text["ERROR #5001: " $piece(text, "ERROR #5001: ", *)
	quit:(text?1"ERROR #"1.N1": ".E) $piece(text, ": ", 2, *)
	quit text
}

}
`;

const ADMIN_SOURCE = String.raw`Include Ensemble

/// Production changes for the SCO Workbench deploy executor, run in a background job.
/// Ens.Director cannot stop a running job when it is driven over the Native SDK: the calling
/// process is in a transaction, so its LOCK - is deferred and the job never sees the release.
/// The backend therefore submits the change here and polls Result().
/// Installed by the SCO Workbench; do not edit.
Class SC.Workbench.BP.Admin
{

Parameter WBVERSION = 5;

/// Start a background change and return its ticket.
/// action: enable | disable (the item, then bring the production up to date) | update |
/// decide (item "analysisId|taskId|option": a person's choice on a workflow task, see Decide).
ClassMethod Submit(action As %String, item As %String = "", timeout As %Integer = 60) As %String
{
	set ticket = $increment(^SC.Workbench.Admin)
	set ^SC.Workbench.Admin(ticket) = $listbuild("running", "", ..Now(), action, item)
	kill:ticket>200 ^SC.Workbench.Admin(ticket - 200)
	job ..Worker(ticket, action, item, timeout)
	quit ticket
}

ClassMethod Worker(ticket As %String, action As %String, item As %String, timeout As %Integer)
{
	set ok = 0, text = ""
	try {
		if (action = "enable") || (action = "disable") {
			set sc = ##class(Ens.Director).EnableConfigItem(item, (action = "enable"), 0)
			if $$$ISERR(sc), $system.Status.GetErrorText(sc) '[ "already" { $$$ThrowStatus(sc) }
			set sc = ##class(Ens.Director).UpdateProduction(timeout)
		} elseif action = "update" {
			set sc = ##class(Ens.Director).UpdateProduction(timeout)
		} elseif action = "decide" {
			// item: "analysisId|taskId|option". Here, not over the Native SDK: that process is in
			// a transaction, so the analysis's save and lock would wait until it ends (and a
			// closed connection rolls the decision back).
			set text = ..Decide($piece(item, "|", 1), $piece(item, "|", 2), $piece(item, "|", 3))
			set sc = $select(text = "OK": $$$OK, 1: $$$ERROR($$$GeneralError, text))
		} else {
			set sc = $$$ERROR($$$GeneralError, "Unknown action "_action)
		}
		set ok = $$$ISOK(sc), text = $select(ok: "OK", 1: $system.Status.GetErrorText(sc))
	} catch ex {
		set text = $system.Status.GetErrorText(ex.AsStatus())
	}
	set ^SC.Workbench.Admin(ticket) = $listbuild($select(ok: "done", 1: "failed"), text, ..Now(), action, item)
}

/// JSON {"state":"running|done|failed|unknown","text":"…","at":"…"}.
ClassMethod Result(ticket As %String) As %String
{
	set r = $get(^SC.Workbench.Admin(ticket))
	quit:r="" {"state": "unknown"}.%ToJSON()
	quit {"state": ($list(r, 1)), "text": ($list(r, 2)), "at": ($list(r, 3))}.%ToJSON()
}

/// Workflow nodes: the user tasks go to (a workflow user, member of the workflow item's role),
/// so a task sent with %UserName is assigned to it. Idempotent. Returns "OK" or the error.
ClassMethod EnsureWorkflow(role As %String, user As %String, fullName As %String = "") As %String
{
	try {
		if '##class(EnsLib.Workflow.RoleDefinition).%ExistsId(role) {
			set r = ##class(EnsLib.Workflow.RoleDefinition).%New()
			set r.Name = role
			$$$ThrowOnError(r.%Save())
		}
		if '##class(EnsLib.Workflow.UserDefinition).%ExistsId(user) {
			$$$ThrowOnError(##class(EnsLib.Workflow.UserDefinition).CreateUser(user, $select(fullName '= "": fullName, 1: user)))
		}
		set member = 0
		set rs = ##class(%SQL.Statement).%ExecDirect(, "SELECT ID FROM EnsLib_Workflow.RoleMembership WHERE RoleName = ? AND UserName = ?", role, user)
		set member = rs.%Next()
		if 'member { $$$ThrowOnError(##class(EnsLib.Workflow.RoleDefinition).AddUserToRole(role, user)) }
		set ^SC.Workbench.Workflow("user") = user, ^SC.Workbench.Workflow("role") = role
		return "OK"
	} catch ex {
		return $system.Status.GetErrorText(ex.AsStatus())
	}
}

/// Take a person's decision on the workflow task a Workbench run waits on, through IRIS Workflow
/// (design 2026-11-02 §4): with the analysis locked, check it waits on this task, mark it running
/// again (so SCO's clean-up job never sees "workflow" with an answered task), then complete the
/// task, which resumes the run. Returns "OK" or why not. Run it through Submit("decide", …).
ClassMethod Decide(analysisId As %String, taskId As %String, option As %String) As %String
{
	// The exclusive lock taken by %OpenId(…, 4) is released when ana goes out of scope.
	try {
		set ana = ##class(SC.Core.Data.Internal.IssueAnalysis).%OpenId(analysisId, 4, .sc)
		if '$isobject(ana) { return "The analysis "_analysisId_" could not be opened: "_$system.Status.GetErrorText(sc) }
		if ana.status '= ana.#STATUSWORKFLOW { return "The analysis is not waiting for a decision (it is "_ana.status_")." }
		if ana.workflowId '= taskId { return "The analysis waits on another task." }
		set task = ##class(EnsLib.Workflow.TaskResponse).%OpenId(taskId)
		if '$isobject(task) { return "The workflow task "_taskId_" does not exist." }
		if task.%TaskStatus.IsComplete { return "The workflow task "_taskId_" was already decided." }
		if '$listfind($listfromstring(task.%Actions, ","), option) { return "The task offers "_task.%Actions_", not "_option_"." }
		set ana.status = ana.#STATUSRUNNINGCUSTOMBP
		set ana.statusMessage = $extract("Deciding: "_option, 1, 1024)
		$$$ThrowOnError(ana.%Save())
		// Who decided: a task completed without being accepted records no user (the inbox records
		// the user who accepted it), so the run reads it from here.
		set ^SC.Workbench.Workflow("decidedBy", taskId) = $username
		set sc = ##class(EnsLib.Workflow.Engine).CompleteTask(task, option)
		if $$$ISERR(sc) {
			kill ^SC.Workbench.Workflow("decidedBy", taskId)
			set ana.status = ana.#STATUSWORKFLOW
			do ana.%Save()
			return $system.Status.GetErrorText(sc)
		}
		return "OK"
	} catch ex {
		return $system.Status.GetErrorText(ex.AsStatus())
	}
}

/// Number of live jobs of a production item (0 when it is stopped).
ClassMethod JobCount(item As %String) As %Integer
{
	set count = 0
	set rs = ##class(%ResultSet).%New("Ens.Job:Enumerate")
	set sc = rs.Execute()
	quit:$$$ISERR(sc) -1
	while rs.Next() {
		set:rs.Get("ConfigName")=item count = count + 1
	}
	quit count
}

ClassMethod Now() As %String [ Private ]
{
	quit $zdatetime($ztimestamp, 3, 1, 3)
}

}
`;

/** The core classes, in compile order (IssueContext writes RunStep rows). */
export const CORE_SYSTEM_CLASSES: readonly SystemClass[] = [
  { name: RUN_STEP_CLASS, source: RUN_STEP_SOURCE },
  { name: ISSUE_CONTEXT_CLASS, source: ISSUE_CONTEXT_SOURCE },
  { name: ADMIN_CLASS, source: ADMIN_SOURCE },
];

/** Every system class, in compile order. */
export function allSystemClasses(): readonly SystemClass[] {
  return [...CORE_SYSTEM_CLASSES, ...AI_SYSTEM_CLASSES];
}

/**
 * The installed version: the lowest WBVERSION across the CORE system classes, or
 * null when any is missing (a partial install counts as not installed). The
 * stage-2 SCO AI Assistant classes are optional — the run time never needs them —
 * so they do not count here.
 */
export async function installedSystemVersion(q: SqlQuerier): Promise<number | null> {
  const names = CORE_SYSTEM_CLASSES.map((c) => c.name);
  const rows = await q.query<{ parent: string; v: unknown }>(
    `SELECT parent, _Default AS v FROM %Dictionary.CompiledParameter WHERE Name = 'WBVERSION' AND parent %INLIST $LISTFROMSTRING(?)`,
    [names.join(',')],
  );
  const found = new Map(rows.map((r) => [String(r.parent), Number(r.v)]));
  if (names.some((n) => !found.has(n))) return null;
  const versions = [...found.values()];
  if (versions.some((v) => !Number.isFinite(v))) return null;
  return Math.min(...versions);
}

/** The version a system class source declares (`Parameter WBVERSION = n;`); 0 when it declares none. */
export function sourceVersion(source: string): number {
  const m = /^Parameter WBVERSION = (\d+);/m.exec(source);
  return m ? Number(m[1]) : 0;
}

/** One optional system class in SCO, against the version this Workbench ships. */
export interface OptionalClassState {
  name: string;
  /** Compiled WBVERSION in SCO; null when the class is not compiled there. */
  installed: number | null;
  expected: number;
  state: 'missing' | 'outdated' | 'current' | 'newer';
}

/**
 * The optional (SCO AI Assistant / data-integration support) classes, each against
 * the version in its own source. They are versioned one by one, not with the core
 * SYSTEM_VERSION: no process runs on them, so updating one needs no pause.
 */
export async function optionalSystemClassStates(q: SqlQuerier): Promise<OptionalClassState[]> {
  const names = AI_SYSTEM_CLASSES.map((c) => c.name);
  if (!names.length) return [];
  const list = names.join(',');
  const [classes, params] = await Promise.all([
    q.query<{ Name: string }>('SELECT Name FROM %Dictionary.CompiledClass WHERE Name %INLIST $LISTFROMSTRING(?)', [list]),
    q.query<{ parent: string; v: unknown }>(
      `SELECT parent, _Default AS v FROM %Dictionary.CompiledParameter WHERE Name = 'WBVERSION' AND parent %INLIST $LISTFROMSTRING(?)`,
      [list],
    ),
  ]);
  const compiled = new Set(classes.map((r) => String(r.Name)));
  const versions = new Map(params.map((r) => [String(r.parent), Number(r.v)]));
  return AI_SYSTEM_CLASSES.map((c) => {
    const expected = sourceVersion(c.source);
    if (!compiled.has(c.name)) return { name: c.name, installed: null, expected, state: 'missing' as const };
    const v = versions.get(c.name);
    const installed = v !== undefined && Number.isFinite(v) ? v : 0;
    const state = installed < expected ? ('outdated' as const) : installed > expected ? ('newer' as const) : ('current' as const);
    return { name: c.name, installed, expected, state };
  });
}

/** Optional system classes that are not compiled in this namespace. */
export async function missingOptionalSystemClasses(q: SqlQuerier): Promise<string[]> {
  return (await optionalSystemClassStates(q)).filter((c) => c.state === 'missing').map((c) => c.name);
}

export interface CompileResultLike {
  ok: boolean;
  errors: string[];
}

export interface ClassCompiler {
  importAndCompile(className: string, source: string): Promise<CompileResultLike>;
}

/**
 * Install (or reinstall) every system class, in order. A core class that does not
 * compile stops the install and is reported; an optional SCO AI Assistant class
 * that does not compile (no embedded Python, say) is only a warning. Recompiling
 * an installed class is idempotent.
 */
export async function installSystemClasses(
  compiler: ClassCompiler,
): Promise<{ ok: boolean; compiled: string[]; warnings: string[]; error?: string }> {
  const compiled: string[] = [];
  const warnings: string[] = [];
  for (const c of CORE_SYSTEM_CLASSES) {
    const r = await compiler.importAndCompile(c.name, c.source);
    if (!r.ok) return { ok: false, compiled, warnings, error: `${c.name}: ${r.errors.join('; ')}` };
    compiled.push(c.name);
  }
  const optional = await installOptionalSystemClasses(compiler, AI_SYSTEM_CLASSES.map((c) => c.name));
  return { ok: true, compiled: [...compiled, ...optional.compiled], warnings: [...warnings, ...optional.warnings] };
}

/**
 * Compile only the named optional classes (missing or outdated ones), never the
 * core classes the deployed processes run on. A failure is a warning: nothing a
 * process needs depends on them.
 */
export async function installOptionalSystemClasses(
  compiler: ClassCompiler,
  names: readonly string[],
): Promise<{ compiled: string[]; warnings: string[] }> {
  const wanted = new Set(names);
  const compiled: string[] = [];
  const warnings: string[] = [];
  for (const c of AI_SYSTEM_CLASSES) {
    if (!wanted.has(c.name)) continue;
    const r = await compiler.importAndCompile(c.name, c.source);
    if (r.ok) compiled.push(c.name);
    else warnings.push(`${c.name} (SCO AI Assistant support) did not compile: ${r.errors.join('; ')}`);
  }
  return { compiled, warnings };
}

/** Submit an enable/disable/update to the Admin background job and wait for its result. */
export async function runAdminChange(
  native: NativeClient,
  action: 'enable' | 'disable' | 'update' | 'decide',
  item: string,
  timeoutSeconds: number,
): Promise<{ ok: boolean; text: string; ms: number }> {
  const started = Date.now();
  const ticket = String(native.callValue(ADMIN_CLASS, 'Submit', action, item, timeoutSeconds));
  const deadline = started + (timeoutSeconds + 30) * 1000;
  for (;;) {
    const raw = String(native.callValue(ADMIN_CLASS, 'Result', ticket));
    const r = JSON.parse(raw) as { state: string; text?: string };
    if (r.state === 'done') return { ok: true, text: r.text ?? 'OK', ms: Date.now() - started };
    if (r.state === 'failed') return { ok: false, text: r.text ?? 'failed', ms: Date.now() - started };
    if (r.state === 'unknown') return { ok: false, text: 'The background job left no result.', ms: Date.now() - started };
    if (Date.now() > deadline) {
      return { ok: false, text: `Timed out after ${timeoutSeconds + 30} s waiting for SCO.`, ms: Date.now() - started };
    }
    await new Promise((res) => setTimeout(res, 250));
  }
}

/** Live jobs of a production item (-1 when SCO could not enumerate them). */
export function itemJobCount(native: NativeClient, item: string): number {
  const raw = native.callValue(ADMIN_CLASS, 'JobCount', item);
  const n = typeof raw === 'bigint' ? Number(raw) : Number(raw);
  return Number.isFinite(n) ? n : -1;
}
