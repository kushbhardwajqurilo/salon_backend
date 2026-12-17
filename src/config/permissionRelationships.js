import {
  CANONICAL_PERMISSIONS,
  resolvePermissionDependencies,
} from "./permissions.js";

const CANONICAL_INDEX = new Map(
  CANONICAL_PERMISSIONS.map((perm) => [
    perm.name,
    {
      key: perm.name,
      name: `${perm.module}: ${perm.action}`,
      module: perm.module,
      description: perm.description,
    },
  ]),
);

export const RELATIONSHIP_CATEGORIES = Object.freeze({
  PAGE_ACCESS: "page_access",
  INITIAL_API: "initial_api",
  SUPPORTING_LOOKUP: "supporting_lookup",
  ACTION_PERMISSION: "action_permission",
  CROSS_MODULE_WORKFLOW: "cross_module_workflow",
  CONFIGURATION_PREREQUISITE: "configuration_prerequisite",
  CONDITIONAL_WORKFLOW: "conditional_workflow",
  FORMAL_MANDATORY: "formal_mandatory",
  FORMAL_CONDITIONAL: "formal_conditional",
  ADVISORY: "advisory",
  ENDPOINT_AND: "endpoint_and",
  OR_ALTERNATIVE: "or_alternative",
  INFORMATIONAL: "informational",
});

const CATEGORY_LABELS = Object.freeze({
  page_access: "Page access",
  initial_api: "Initial page data / API",
  supporting_lookup: "Supporting lookup",
  action_permission: "Action-specific permission",
  cross_module_workflow: "Cross-module workflow",
  configuration_prerequisite: "Configuration prerequisite",
  conditional_workflow: "Conditional workflow",
  formal_mandatory: "Formal mandatory dependency",
  formal_conditional: "Formal conditional dependency",
  advisory: "Advisory recommendation",
  endpoint_and: "Endpoint-level AND requirement",
  or_alternative: "OR alternative (anyOf)",
  informational: "Informational workflow relationship",
});

const rel = (
  anyOf,
  category,
  reason,
  evidence,
  options = {},
) => ({
  anyOf,
  category,
  relationshipLabel: CATEGORY_LABELS[category] || category,
  formalClassification: options.formalClassification || "informational",
  reason,
  evidence,
  ...(options.condition ? { condition: options.condition } : {}),
  ...(options.conditionId ? { conditionId: options.conditionId } : {}),
  semantics: options.semantics || (anyOf.length > 1 ? "OR" : "SINGLE"),
  status: options.status || "verified",
  selectable: options.selectable !== false,
});

/**
 * Verified cross-module and intra-module permission relationships anchored in
 * source inspection and the 28 RBAC audit deliverables. Formal role-save
 * validation remains separately governed by APPROVED_DEPENDENCY_EDGES in permissions.js.
 */
export const PERMISSION_RELATIONSHIPS = Object.freeze({
  "dashboard.view": [
    rel(
      ["billing.view"],
      "informational",
      "Enables Revenue & Billing intelligence widgets on /dashboard; missing it only omits that widget.",
      "backend/src/services/dashboard/dashboardOverview.service.js",
      { condition: "Optional widget slice inside GET /dashboard/overview" },
    ),
    rel(
      ["appointments.view"],
      "informational",
      "Enables Appointment count & schedule summary widgets on /dashboard.",
      "backend/src/services/dashboard/dashboardOverview.service.js",
      { condition: "Optional widget slice inside GET /dashboard/overview" },
    ),
    rel(
      ["finance.view"],
      "informational",
      "Enables Financial overview summary cards on /dashboard.",
      "backend/src/services/dashboard/dashboardOverview.service.js",
      { condition: "Optional widget slice inside GET /dashboard/overview" },
    ),
    rel(
      ["inventory.view"],
      "informational",
      "Enables Low-Stock alert group in /dashboard alerts.",
      "backend/src/services/dashboard/dashboardAlerts.service.js",
      { condition: "Optional alert group inside GET /dashboard/alerts" },
    ),
    rel(
      ["employees.leaves.view"],
      "informational",
      "Enables Pending Leave alert group in /dashboard alerts.",
      "backend/src/services/dashboard/dashboardAlerts.service.js",
      { condition: "Optional alert group inside GET /dashboard/alerts" },
    ),
  ],

  "users.view": [
    rel(
      ["users.create"],
      "action_permission",
      "Allows opening Create User from the Staff Directory (/users).",
      "frontend/src/lib/permissions/routePermissions.ts (/users)",
    ),
    rel(
      ["users.update"],
      "action_permission",
      "Allows editing user details, lock/unlock, and status changes from /users.",
      "backend/src/routers/users/user.routes.js (PATCH /users/:id*)",
    ),
    rel(
      ["employees.view"],
      "supporting_lookup",
      "Used on Employee Details (/employees/[employeeId]) to display the linked user account.",
      "frontend/src/features/employees/components/EmployeeDetailsPage.tsx",
    ),
  ],

  "users.create": [
    rel(
      ["users.view"],
      "or_alternative",
      "/users allows users.view OR users.create; without users.view the directory table stays empty.",
      "frontend/src/lib/permissions/routePermissions.ts (/users)",
      { condition: "Optional directory list display alongside user creation" },
    ),
    rel(
      ["roles.view"],
      "supporting_lookup",
      "Optional full role catalogue in UserForm; creation without roles.view uses scoped GET /users/assignable-roles.",
      "backend/src/routers/users/user.routes.js (GET /users/assignable-roles); frontend/src/features/users/components/UserForm.tsx",
      { formalClassification: "advisory" },
    ),
    rel(
      ["employees.view"],
      "supporting_lookup",
      "Loads unlinked staff options when linking a new login to an employee profile.",
      "frontend/src/features/users/components/UserForm.tsx",
      { condition: "Only when linking a user login to an existing employee" },
    ),
    rel(
      ["branches.view"],
      "supporting_lookup",
      "Loads full branch directory for branchAccess assignment; falls back to session branches on 403.",
      "frontend/src/features/branches/hooks/useBranches.ts",
    ),
  ],

  "users.update": [
    rel(
      ["users.view"],
      "page_access",
      "/users requires users.view OR users.create to open the UI where edit actions live.",
      "frontend/src/lib/permissions/routePermissions.ts",
    ),
    rel(
      ["roles.view"],
      "supporting_lookup",
      "Optional role catalog when changing a user's role; falls back to GET /users/assignable-roles.",
      "frontend/src/features/users/components/UserForm.tsx",
    ),
    rel(
      ["branches.view"],
      "supporting_lookup",
      "Optional branch selector lookup when modifying user branchAccess; falls back to session branches.",
      "frontend/src/features/branches/hooks/useBranches.ts",
    ),
  ],

  "roles.view": [
    rel(
      ["roles.create"],
      "action_permission",
      "Enables Create Custom Role action in /roles.",
      "backend/src/routers/rbac/rbac.routes.js (POST /rbac/roles)",
    ),
    rel(
      ["roles.update"],
      "action_permission",
      "Enables saving permission matrix assignments in /roles.",
      "backend/src/routers/rbac/rbac.routes.js (PUT /rbac/roles/:roleId/permissions)",
    ),
    rel(
      ["roles.delete"],
      "action_permission",
      "Enables deleting non-system roles without assigned users in /roles.",
      "backend/src/routers/rbac/rbac.routes.js (DELETE /rbac/roles/:roleId)",
    ),
  ],

  "roles.create": [
    rel(
      ["roles.view"],
      "page_access",
      "Entering /roles to trigger role creation requires roles.view.",
      "frontend/src/lib/permissions/routePermissions.ts (/roles)",
    ),
    rel(
      ["roles.update"],
      "action_permission",
      "Newly created roles start with zero permissions until updated via PUT /rbac/roles/:id/permissions.",
      "backend/src/services/roles/role.service.js",
    ),
  ],

  "roles.delete": [
    rel(
      ["roles.view"],
      "page_access",
      "Deleting roles from the /roles navigation panel requires roles.view to list roles.",
      "frontend/src/features/roles/components/RolesView.tsx",
    ),
  ],

  "organizations.view": [
    rel(
      ["settings.view"],
      "or_alternative",
      "GET /settings/organization accepts settings.view OR organizations.view, though entering /settings UI currently requires settings.view.",
      "backend/src/routers/settings/settings.routes.js:40-44; frontend/src/lib/permissions/routePermissions.ts:56",
    ),
    rel(
      ["organizations.update"],
      "action_permission",
      "Enables saving corporate details via PUT /settings/organization.",
      "backend/src/routers/settings/settings.routes.js:46-51",
    ),
  ],

  "organizations.update": [
    rel(
      ["settings.view"],
      "page_access",
      "/settings UI requires settings.view to open the Organization panel (API also accepts organizations.update).",
      "frontend/src/lib/permissions/routePermissions.ts:56; backend/src/routers/settings/settings.routes.js:46-51",
    ),
  ],

  "branches.view": [
    rel(
      ["branches.create"],
      "action_permission",
      "Allows registering new physical branch locations from /branches.",
      "backend/src/routers/branches/branch.routes.js",
    ),
    rel(
      ["branches.update"],
      "action_permission",
      "Allows updating branch hours, address, and status from /branches.",
      "backend/src/routers/branches/branch.routes.js",
    ),
    rel(
      ["branches.delete"],
      "action_permission",
      "Allows deactivating branches from /branches.",
      "backend/src/routers/branches/branch.routes.js",
    ),
  ],

  "branches.create": [
    rel(["branches.view"], "page_access", "Entering /branches UI requires branches.view.", "routePermissions.ts (/branches)"),
  ],
  "branches.update": [
    rel(["branches.view"], "page_access", "Entering /branches UI requires branches.view.", "routePermissions.ts (/branches)"),
  ],
  "branches.delete": [
    rel(["branches.view"], "page_access", "Entering /branches UI requires branches.view.", "routePermissions.ts (/branches)"),
  ],

  "customers.view": [
    rel(["customers.create"], "action_permission", "Enables creating customer records from /customers.", "customer.routes.js (POST /customers)"),
    rel(["customers.update"], "action_permission", "Enables editing customer profiles, notes, and reactivation on /customers/[customerId].", "CustomerDetailsPage.tsx"),
    rel(["customers.delete"], "action_permission", "Enables deleting customer profiles from /customers/[customerId].", "CustomerDetailsPage.tsx"),
    rel(
      ["billing.view"],
      "cross_module_workflow",
      "Loads the Billing & Invoices tab inside Customer Details (/customers/[customerId]).",
      "frontend/src/features/customers/components/CustomerBillingTab.tsx; useBillingQueries.ts",
      { condition: "Only when opening the Billing & Invoices tab" },
    ),
    rel(
      ["subscriptions.view"],
      "cross_module_workflow",
      "Loads the Subscriptions tab inside Customer Details (/customers/[customerId]).",
      "frontend/src/features/customers/components/CustomerSubscriptionsTab.tsx; useSubscriptions.ts",
      { condition: "Only when opening the Subscriptions tab" },
    ),
    rel(
      ["memberships.view"],
      "cross_module_workflow",
      "Loads the Memberships tab inside Customer Details (/customers/[customerId]).",
      "frontend/src/features/customers/components/CustomerMembershipsProfileTab.tsx; useMemberships.ts",
      { condition: "Only when opening the Memberships tab" },
    ),
    rel(
      ["loyalty.view"],
      "cross_module_workflow",
      "Loads customer loyalty ledger transactions inside Customer Details Loyalty tab (GET /loyalty/customers/:customerId/ledger enforces loyalty.view).",
      "frontend/src/features/loyalty/components/CustomerLoyaltyLedgerTable.tsx; backend/src/routers/loyalty/loyalty.router.js:43-48",
      { condition: "Only when opening the Loyalty Account tab" },
    ),
    rel(
      ["loyalty.adjust"],
      "cross_module_workflow",
      "Enables adjusting loyalty points from Customer Details Loyalty tab.",
      "frontend/src/features/customers/components/CustomerLoyaltyTab.tsx:18; loyalty.router.js:51-56",
      { condition: "Only when adjusting customer loyalty points" },
    ),
  ],

  "customers.create": [
    rel(["customers.view"], "page_access", "Viewing customer directory / selector after creation uses customers.view.", "customer.routes.js"),
  ],
  "customers.update": [
    rel(["customers.view"], "page_access", "Entering /customers/[customerId] profile to edit requires customers.view.", "CustomerDetailsPage.tsx"),
    rel(["customers.edit"], "informational", "Bidirectional permission alias: customers.edit and customers.update authorize identically.", "backend/src/config/permissions.js (PERMISSION_ALIASES)"),
  ],
  "customers.edit": [
    rel(["customers.update"], "informational", "Bidirectional compatibility alias for customers.update.", "backend/src/config/permissions.js (PERMISSION_ALIASES)"),
  ],
  "customers.delete": [
    rel(["customers.view"], "page_access", "Entering /customers/[customerId] delete dialog requires customers.view.", "CustomerDetailsPage.tsx"),
  ],

  "appointments.view": [
    rel(
      ["appointments.create"],
      "action_permission",
      "Enables New Appointment booking actions from the /appointments calendar.",
      "frontend/src/features/appointments/components/AppointmentsClient.tsx",
    ),
    rel(
      ["appointments.edit"],
      "action_permission",
      "Enables editing appointment metadata and committed services.",
      "backend/src/routers/appointments/appointment.router.js (PUT /:id, POST /:id/services/*)",
    ),
    rel(
      ["appointments.reschedule"],
      "action_permission",
      "Enables rescheduling appointment dates/times in /appointments.",
      "backend/src/routers/appointments/appointment.router.js (PATCH /:id/reschedule)",
    ),
    rel(
      ["appointments.assign_staff"],
      "action_permission",
      "Enables assigning or reassigning stylists via PATCH /:id/assign-staff.",
      "backend/src/routers/appointments/appointment.router.js (PATCH /:id/assign-staff)",
    ),
    rel(
      ["appointments.update_status"],
      "action_permission",
      "Enables check-in, in-progress, and completion transitions.",
      "backend/src/routers/appointments/appointment.router.js (PATCH /:id/status)",
    ),
    rel(
      ["appointments.cancel"],
      "action_permission",
      "Enables cancelling appointments via PATCH /:id/status (status === cancelled).",
      "backend/src/routers/appointments/appointment.router.js:167-189",
    ),
    rel(
      ["appointments.delete"],
      "action_permission",
      "Enables permanently deleting appointments.",
      "backend/src/routers/appointments/appointment.router.js",
    ),
    rel(
      ["appointments.reminders.send"],
      "action_permission",
      "Enables triggering manual reminder notifications from AppointmentDetailsDialog.",
      "backend/src/routers/appointments/appointment.router.js (POST /:id/reminder/trigger)",
    ),
    rel(
      ["settings.view"],
      "configuration_prerequisite",
      "Loads branch walk-in and advance-booking settings via GET /settings/effective (uses defaults if omitted).",
      "frontend/src/features/appointments/components/CreateAppointmentDialog.tsx:818-820",
    ),
  ],

  "appointments.create": [
    rel(
      ["appointments.view"],
      "or_alternative",
      "/appointments allows appointments.view OR appointments.create; create-only users book without loading the full schedule.",
      "frontend/src/lib/permissions/routePermissions.ts:31; AppointmentsClient.tsx",
      { condition: "Optional full schedule visibility alongside booking creation" },
    ),
    rel(
      ["customers.view"],
      "supporting_lookup",
      "Booking uses scoped GET /appointments/booking-lookups/customers (no customers.view required); grant customers.view only if full customer profiles are needed.",
      "backend/src/routers/appointments/appointment.router.js (GET /booking-lookups/:kind); CreateAppointmentDialog.tsx",
      { condition: "Optional full customer profile view beyond scoped booking lookup" },
    ),
    rel(
      ["services.view"],
      "supporting_lookup",
      "Booking uses scoped GET /appointments/booking-lookups/services (no services.view required); grant services.view only for full service catalog management.",
      "backend/src/routers/appointments/appointment.router.js (GET /booking-lookups/:kind); CreateAppointmentDialog.tsx:1316",
      { condition: "Optional full service catalog beyond scoped booking lookup" },
    ),
    rel(
      ["employees.view"],
      "supporting_lookup",
      "Booking uses scoped GET /appointments/booking-lookups/staff and /availability/staff; grant employees.view only for full HR profiles.",
      "backend/src/routers/appointments/appointment.router.js; CreateAppointmentDialog.tsx:1336",
      { condition: "Optional full employee HR profiles beyond scoped staff availability" },
    ),
    rel(
      ["settings.view"],
      "configuration_prerequisite",
      "Reads allowWalkIns and allowAdvanceBookings from GET /settings/effective when permitted; falls back safely to defaults.",
      "frontend/src/features/appointments/components/CreateAppointmentDialog.tsx:818-820",
    ),
    rel(
      ["subscriptions.view"],
      "conditional_workflow",
      "Required only when viewing customer subscriptions inside CreateAppointmentDialog.",
      "frontend/src/features/appointments/components/CreateAppointmentDialog.tsx:822,923",
      { condition: "Booking with customer subscription inspection" },
    ),
    rel(
      ["memberships.view"],
      "conditional_workflow",
      "Required only when checking customer active membership benefits inside CreateAppointmentDialog.",
      "frontend/src/features/appointments/components/CreateAppointmentDialog.tsx:823,941",
      { condition: "Booking with membership benefit application" },
    ),
  ],

  "appointments.assign_staff": [
    rel(
      ["appointments.view", "appointments.create"],
      "page_access",
      "Opening /appointments requires appointments.view OR appointments.create; staff list uses scoped /booking-lookups/staff.",
      "frontend/src/lib/permissions/routePermissions.ts:31; appointment.router.js",
    ),
  ],

  "appointments.update_status": [
    rel(
      ["subscriptions.redeem"],
      "endpoint_and",
      "POST /appointments/:id/complete-with-subscription enforces sequential appointments.update_status AND subscriptions.redeem.",
      "backend/src/routers/appointments/appointment.router.js:221-222",
      {
        formalClassification: "conditional",
        conditionId: "subscription_completion_workflow",
        condition: "Only when completing an appointment using a customer subscription",
        semantics: "AND",
      },
    ),
    rel(
      ["appointments.cancel"],
      "conditional_workflow",
      "Transitioning appointment status to 'cancelled' on PATCH /appointments/:id/status checks appointments.cancel.",
      "backend/src/routers/appointments/appointment.router.js:167-189",
      { condition: "Only when target status is 'cancelled'" },
    ),
    rel(
      ["appointments.force_early_start"],
      "conditional_workflow",
      "Starting more than 15 minutes early enforces appointments.force_early_start alongside update_status.",
      "backend/src/routers/appointments/appointment.router.js (PATCH /:id/status)",
      { condition: "Only when forceEarlyStart flag is true" },
    ),
    rel(
      ["appointments.reschedule"],
      "conditional_workflow",
      "Overdue staff override during status change checks appointments.reschedule.",
      "backend/src/routers/appointments/appointment.router.js (PATCH /:id/status)",
      { condition: "Only when allowOverdueStaffOverride flag is true" },
    ),
  ],

  "appointments.edit": [
    rel(["appointments.view"], "page_access", "Inspecting and selecting existing appointments for editing uses /appointments (appointments.view).", "AppointmentsClient.tsx"),
  ],
  "appointments.reschedule": [
    rel(["appointments.view"], "page_access", "Viewing schedule slots for rescheduling uses appointments.view.", "AppointmentsClient.tsx"),
  ],
  "appointments.cancel": [
    rel(["appointments.view"], "page_access", "Selecting an appointment in /appointments to cancel requires appointments.view.", "AppointmentDetailsDialog.tsx"),
  ],
  "appointments.delete": [
    rel(["appointments.view"], "page_access", "Selecting an appointment in /appointments to delete requires appointments.view.", "AppointmentsClient.tsx"),
  ],
  "appointments.reminders.send": [
    rel(["appointments.view"], "page_access", "Triggering a reminder from AppointmentDetailsDialog uses appointments.view.", "AppointmentDetailsDialog.tsx"),
  ],
  "appointments.force_early_start": [
    rel(
      ["appointments.update_status"],
      "conditional_workflow",
      "Checked dynamically inside PATCH /appointments/:id/status when forceEarlyStart is requested.",
      "backend/src/routers/appointments/appointment.router.js",
      { condition: "Requires base status transition capability" },
    ),
  ],

  "employees.view": [
    rel(["employees.create"], "action_permission", "Enables hiring/adding new employee profiles from /employees.", "staff.routes.js (POST /staff)"),
    rel(["employees.update"], "action_permission", "Enables editing details, restoring profiles, linking users, and editing roster shifts.", "EmployeeDetailsPage.tsx; staff.routes.js"),
    rel(["employees.delete"], "action_permission", "Enables deactivating/deleting employee profiles from Employee Details.", "EmployeeDetailsPage.tsx:128; staff.routes.js:62-69"),
    rel(["employees.assign_branch"], "action_permission", "Enables assigning/removing branches on /employees/[employeeId] Branches tab.", "EmployeeDetailsPage.tsx"),
    rel(["employees.assign_service"], "action_permission", "Enables assigning/removing service capabilities on Service Capabilities tab.", "EmployeeDetailsPage.tsx"),
    rel(["branches.view"], "supporting_lookup", "Displays branch catalog for branch assignment selector on Employee Details.", "EmployeeDetailsPage.tsx:93", { condition: "Only needed to assign branches" }),
    rel(["services.view"], "supporting_lookup", "Displays service catalog for service capability assignment on Employee Details.", "EmployeeDetailsPage.tsx:95", { condition: "Only needed to assign services" }),
    rel(["users.view"], "cross_module_workflow", "Loads linked user account details on User Account tab (skipped safely if absent).", "EmployeeDetailsPage.tsx:148; useUser.ts", { condition: "Only when viewing linked login details" }),
    rel(["payroll.view"], "cross_module_workflow", "Loads salary & payroll summary on Payroll & Salary tab (gated safely).", "EmployeePayrollTab.tsx:45-90", { condition: "Only when opening Payroll tab" }),
    rel(["attendance.view"], "cross_module_workflow", "Loads biometric device mappings on Attendance Device IDs tab via GET /attendance/mappings.", "EmployeeAttendanceTab.tsx:36; useAttendance.ts:124; attendance.router.js:56-62", { condition: "Only when opening Attendance Device IDs tab" }),
    rel(["attendance.adjust"], "cross_module_workflow", "Enables adding and deactivating biometric device mappings in Attendance Device IDs tab.", "EmployeeAttendanceTab.tsx:33,68; attendance.router.js:70-90", { condition: "Only when modifying device mappings" }),
    rel(["incentives.view", "incentives.view.all"], "cross_module_workflow", "Loads employee incentive ledger and recovery obligations on Incentives & Performance tab (OR authorized).", "EmployeeIncentivesTab.tsx:120-166; incentives.routes.js:184-203", { condition: "Only when opening Incentives & Performance tab", semantics: "OR" }),
  ],

  "employees.create": [
    rel(["employees.view"], "page_access", "Entering /employees to trigger employee creation requires employees.view.", "routePermissions.ts (/employees)"),
  ],
  "employees.delete": [
    rel(["employees.view"], "page_access", "Entering /employees/[employeeId] to delete an employee requires employees.view.", "EmployeeDetailsPage.tsx"),
  ],

  "employees.update": [
    rel(["employees.view"], "page_access", "Entering /employees/[employeeId] to edit profile or roster requires employees.view.", "EmployeeDetailsPage.tsx"),
  ],
  "employees.assign_branch": [
    rel(["employees.view"], "page_access", "Opening /employees/[employeeId] requires employees.view.", "EmployeeDetailsPage.tsx"),
    rel(["branches.view"], "supporting_lookup", "Loads branch choices in the branch assignment dropdown.", "EmployeeDetailsPage.tsx:93"),
  ],
  "employees.assign_service": [
    rel(["employees.view"], "page_access", "Opening /employees/[employeeId] requires employees.view.", "EmployeeDetailsPage.tsx"),
    rel(["services.view"], "supporting_lookup", "Loads service choices in the capability assignment dropdown.", "EmployeeDetailsPage.tsx:95"),
  ],

  "employees.leaves.view": [
    rel(["employees.leaves.manage"], "action_permission", "Enables approving/rejecting requests and applying on behalf of other staff.", "leave.router.js (requireOnBehalfManage)"),
    rel(
      ["settings.view"],
      "or_alternative",
      "GET /settings/leave-policies accepts settings.view OR employees.leaves.view.",
      "backend/src/routers/settings/settings.routes.js",
    ),
  ],
  "employees.leaves.manage": [
    rel(["employees.leaves.view"], "page_access", "Viewing leave queue to approve/reject uses employees.leaves.view.", "routePermissions.ts (/leaves)"),
  ],

  "billing.view": [
    rel(["billing.checkout"], "action_permission", "Enables invoice draft edits, finalization, and POS checkout actions.", "billing.router.js"),
    rel(["payments.view"], "cross_module_workflow", "Viewing payment history alongside invoices uses payments.view.", "InvoiceDetailsPage.tsx"),
    rel(["payments.receive"], "action_permission", "Enables Record Payment modal inside Invoice Details.", "InvoiceDetailsPage.tsx:144"),
    rel(["payments.refund"], "action_permission", "Enables refunds, returns, and payment voiding on Invoice Details.", "billing.router.js:233-304"),
    rel(["billing.void"], "action_permission", "Enables cancelling/voiding finalized invoices.", "billing.router.js"),
    rel(["billing.attribution.correct"], "action_permission", "Enables correcting seller/handler attribution lines on draft invoices.", "billing.router.js"),
    rel(
      ["memberships.view"],
      "or_alternative",
      "GET /billing/membership-plans accepts billing.view OR billing.checkout OR memberships.view as a scoped lookup.",
      "backend/src/routers/billing/billing.router.js:113",
    ),
    rel(["incentives.fulfillment.confirm"], "cross_module_workflow", "Enables confirming fulfillment items on InvoiceDetailsPage.", "InvoiceDetailsPage.tsx"),
    rel(
      ["billing.view"],
      "supporting_lookup",
      "GET /billing/invoices/:id and GET /billing/invoices/:id/pdf return sanitized organization and branch branding (preserving finalized snapshots with live-branding fallback for draft/legacy invoices) under billing.view, without requiring settings.view or organizations.view.",
      "backend/src/services/billing/billing.service.js; frontend/src/features/billing/components/InvoiceDetailsPage.tsx",
    ),
  ],

  "billing.checkout": [
    rel(
      ["billing.view"],
      "or_alternative",
      "/billing/sales/new and GET /billing/checkout-queue accept billing.view OR billing.checkout; full /billing invoice history and /billing/[id] details require billing.view.",
      "frontend/src/lib/permissions/routePermissions.ts:13-14; backend/src/routers/billing/billing.router.js:102-146",
      { condition: "Optional invoice history & details views outside direct POS" },
    ),
    rel(
      ["coupons.apply"],
      "endpoint_and",
      "POST/DELETE /billing/invoices/:id/coupons enforces requireAllPermissions(['billing.checkout', 'coupons.apply']).",
      "backend/src/routers/billing/billing.router.js:201,209; InvoiceDetailsPage.tsx:141",
      {
        formalClassification: "conditional",
        conditionId: "invoice_coupon_workflow",
        condition: "Only when applying or removing coupons on an invoice",
        semantics: "AND",
      },
    ),
    rel(
      ["subscriptions.otp_manual_override"],
      "endpoint_and",
      "POST /billing/invoices/:id/subscription-otp/manual-override enforces requireAllPermissions(['billing.checkout', 'subscriptions.otp_manual_override']).",
      "backend/src/routers/billing/billing.router.js; InvoiceDetailsPage.tsx",
      {
        formalClassification: "conditional",
        conditionId: "invoice_subscription_manual_override_workflow",
        condition: "Only when authorizing subscription consumption via manual OTP override on an invoice",
        semantics: "AND",
      },
    ),
    rel(
      ["customers.view"],
      "supporting_lookup",
      "Loads customer selector and search inside POS (/billing/sales/new); skipped cleanly if absent.",
      "frontend/src/features/billing/components/SalesWorkspaceView.tsx:237",
      { condition: "Optional POS customer directory search" },
    ),
    rel(
      ["services.view"],
      "supporting_lookup",
      "Loads service catalog and categories tabs inside POS (/billing/sales/new).",
      "frontend/src/features/billing/components/SalesWorkspaceView.tsx:211,443",
      { condition: "Optional POS services catalog tab" },
    ),
    rel(
      ["inventory.view"],
      "supporting_lookup",
      "Loads retail products tab inside POS (/billing/sales/new).",
      "frontend/src/features/billing/components/SalesWorkspaceView.tsx:45",
      { condition: "Optional POS retail products tab" },
    ),
    rel(
      ["memberships.view"],
      "or_alternative",
      "GET /billing/membership-plans accepts billing.view OR billing.checkout OR memberships.view; full customer membership tab gates on memberships.view.",
      "backend/src/routers/billing/billing.router.js:113; SalesWorkspaceView.tsx:222,284",
    ),
    rel(
      ["subscriptions.view"],
      "cross_module_workflow",
      "Loads subscription plans and customer subscriptions inside POS when permitted.",
      "frontend/src/features/billing/components/SalesWorkspaceView.tsx:216,265",
      { condition: "Optional POS subscription selling/redemption display" },
    ),
    rel(
      ["loyalty.view"],
      "cross_module_workflow",
      "Enables loyalty points preview during POS checkout.",
      "frontend/src/features/billing/components/SaleBasketPanel.tsx",
      { condition: "Optional loyalty redemption preview in POS" },
    ),
  ],

  "coupons.apply": [
    rel(
      ["billing.checkout"],
      "endpoint_and",
      "POST/DELETE /billing/invoices/:id/coupons requires BOTH billing.checkout AND coupons.apply at runtime.",
      "backend/src/routers/billing/billing.router.js:201,209",
      { semantics: "AND", condition: "Required at coupon endpoint alongside coupons.apply" },
    ),
  ],

  "payments.view": [
    rel(["billing.view"], "page_access", "Opening /billing/[id] Invoice Details to view invoice payment receipts uses billing.view.", "InvoiceDetailsPage.tsx; useBillingQueries.ts:51-70"),
    rel(["payments.receive"], "action_permission", "Enables recording transaction payments on /billing/[id].", "billing.router.js:285-291"),
    rel(["payments.refund"], "action_permission", "Enables issuing refunds and voiding payments (refund-context accepts payments.view OR payments.refund).", "billing.router.js:245-306"),
  ],
  "payments.receive": [
    rel(["billing.view"], "page_access", "Opening /billing/[id] to record invoice payments uses billing.view.", "InvoiceDetailsPage.tsx"),
  ],
  "payments.refund": [
    rel(["billing.view"], "page_access", "Opening /billing/[id] to issue refunds or void payments uses billing.view.", "InvoiceDetailsPage.tsx"),
    rel(["payments.view"], "or_alternative", "GET /billing/invoices/:id/refund-context accepts payments.view OR payments.refund.", "billing.router.js"),
  ],
  "billing.void": [
    rel(["billing.view"], "page_access", "Opening /billing/[id] to void an invoice uses billing.view.", "InvoiceDetailsPage.tsx"),
  ],
  "billing.attribution.correct": [
    rel(["billing.view"], "page_access", "Opening /billing/[id] attribution correction UI uses billing.view.", "InvoiceDetailsPage.tsx"),
  ],

  "subscriptions.redeem": [
    rel(
      ["appointments.update_status"],
      "endpoint_and",
      "Completing an appointment via POST /appointments/:id/complete-with-subscription requires BOTH appointments.update_status AND subscriptions.redeem.",
      "backend/src/routers/appointments/appointment.router.js:221-222",
      { semantics: "AND", condition: "Appointment-backed redemption only; standalone /subscriptions/:id/redeem needs only subscriptions.redeem" },
    ),
    rel(
      ["subscriptions.otp_manual_override"],
      "endpoint_and",
      "Completing an appointment via POST /appointments/:id/complete-with-subscription using manualOverride requires subscriptions.otp_manual_override.",
      "backend/src/services/appointments/appointment.service.js; SubscriptionVerificationModal.tsx",
      {
        formalClassification: "conditional",
        conditionId: "appointment_subscription_manual_override_workflow",
        semantics: "AND",
        condition: "Only when completing a subscription appointment using manual OTP override instead of customer OTP",
      },
    ),
    rel(["subscriptions.view"], "page_access", "Opening /subscriptions/[id] to trigger standalone redemption uses subscriptions.view.", "subscription.routes.js"),
  ],

  "subscriptions.otp_manual_override": [
    rel(
      ["billing.checkout"],
      "action_permission",
      "Used on /billing/[id] alongside billing.checkout when staff with subscriptions.otp_manual_override authorize subscription consumption without customer OTP.",
      "backend/src/routers/billing/billing.router.js; InvoiceDetailsPage.tsx",
      { condition: "Required only when invoking manual OTP override on invoice finalization" },
    ),
    rel(
      ["appointments.update_status", "subscriptions.redeem"],
      "action_permission",
      "Used on POST /appointments/:id/complete-with-subscription alongside appointments.update_status and subscriptions.redeem when staff authorize appointment subscription consumption via manual OTP override.",
      "backend/src/routers/appointments/appointment.router.js; SubscriptionVerificationModal.tsx",
      { condition: "Required only when invoking manual OTP override on appointment completion" },
    ),
  ],

  "memberships.view": [
    rel(
      ["billing.view", "billing.checkout"],
      "or_alternative",
      "Co-authorized peers on GET /billing/membership-plans: endpoint accepts billing.view OR billing.checkout OR memberships.view.",
      "backend/src/routers/billing/billing.router.js:113",
    ),
    rel(["memberships.sell"], "action_permission", "Allows selling membership plans from /memberships.", "membership.routes.js"),
    rel(["memberships.configure"], "action_permission", "Allows managing membership plans and member status/beneficiaries.", "membership.routes.js"),
  ],

  "finance.view": [
    rel(["finance.cash_register.view"], "or_alternative", "Co-authorized with finance.view on cash-register & day-closure reads (requireRegisterView).", "backend/src/routers/finance/finance.routes.js:21"),
    rel(["finance.create"], "action_permission", "Enables register open, cash movements, close, and day-closure submission in /finance.", "FinanceDashboardView.tsx"),
    rel(["finance.edit"], "action_permission", "Enables register initialization, receiver confirmation, and closure approvals in /finance.", "FinanceDashboardView.tsx"),
    rel(["finance.transactions.view"], "action_permission", "Unlocks Transactions Explorer queries (GET /finance/transactions strictly enforces finance.transactions.view).", "backend/src/routers/finance/finance.routes.js:190-196; FinanceDashboardView.tsx:44-45", { condition: "Only when opening the Transactions tab" }),
    rel(["finance.audit.view"], "action_permission", "Unlocks Audit History tab and queries (GET /finance/audit-history strictly enforces finance.audit.view).", "backend/src/routers/finance/finance.routes.js:201-207; FinanceDashboardView.tsx:46", { condition: "Only when opening the Audit History tab" }),
    rel(["finance.reports.export"], "action_permission", "Unlocks Financial Reports CSV export (GET /finance/reports/export strictly enforces finance.reports.export).", "backend/src/routers/finance/finance.routes.js:220-226; FinanceDashboardView.tsx:50-51", { condition: "Only when exporting financial reports" }),
    rel(["expenses.view"], "cross_module_workflow", "Renders the Expenses & Petty Cash tab inside /finance.", "FinanceDashboardView.tsx:43,133", { condition: "Only when opening Expenses tab in Finance" }),
    rel(["procurement.orders.view"], "cross_module_workflow", "Loads GET /procurement/overview metrics inside Finance Operating Profit & Suppliers views.", "OperatingProfitOverview.tsx:41; SupplierObligationsView.tsx:24", { condition: "Only when procurement overview metrics are displayed" }),
    rel(
      ["campaigns.view"],
      "or_alternative",
      "UNRESOLVED PO DECISION: GET /api/v1/marketing/campaigns* currently authorizes campaigns.view OR finance.view.",
      "backend/src/routers/marketing/campaign.routes.js; CampaignAttributionView.tsx",
      {
        status: "pending_product_decision",
        condition: "Pending Product Owner confirmation on whether finance.view retains campaign attribution read access",
      },
    ),
  ],

  "finance.cash_register.view": [
    rel(["finance.view"], "or_alternative", "Co-authorized peer on cash-register & day-closure reads (requireRegisterView accepts finance.view OR finance.cash_register.view).", "backend/src/routers/finance/finance.routes.js:21"),
    rel(["finance.create"], "action_permission", "Pairs with finance.cash_register.view for cashier cash-register open/close/day-closure submission.", "finance.routes.js"),
    rel(["finance.edit"], "action_permission", "Pairs with finance.cash_register.view for closure review/reconciliation.", "finance.routes.js"),
  ],

  "finance.reports.export": [
    rel(
      ["finance.view"],
      "initial_api",
      "FinancialReportsView loads JSON preview via GET /finance/reports/summary (finance.view), while CSV download uses GET /finance/reports/export (finance.reports.export).",
      "frontend/src/features/finance/components/FinancialReportsView.tsx:46-56; backend/src/routers/finance/finance.routes.js:212-226",
      { condition: "Optional JSON preview table inside Reports tab" },
    ),
  ],

  "procurement.suppliers.view": [
    rel(
      ["procurement.orders.view"],
      "cross_module_workflow",
      "/procurement allows procurement.suppliers.view OR procurement.orders.view; overview/orders tabs require procurement.orders.view.",
      "frontend/src/features/procurement/components/ProcurementHubView.tsx:36-40",
    ),
    rel(["procurement.suppliers.manage"], "action_permission", "Enables creating/editing suppliers in /procurement.", "procurement.routes.js"),
  ],

  "procurement.orders.view": [
    rel(["procurement.orders.create"], "action_permission", "Enables creating purchase orders in /procurement.", "procurement.routes.js"),
    rel(["procurement.orders.update"], "action_permission", "Enables updating PO status and goods receiving in /procurement.", "procurement.routes.js"),
    rel(["procurement.invoices.manage"], "action_permission", "Enables matching supplier invoices against POs.", "procurement.routes.js"),
    rel(["procurement.payments.manage"], "action_permission", "Enables recording supplier payable payments.", "procurement.routes.js"),
  ],

  "incentives.view": [
    rel(["incentives.view.all"], "or_alternative", "/incentives and backend read endpoints accept incentives.view OR incentives.view.all.", "incentives.routes.js; routePermissions.ts"),
    rel(["employees.view"], "supporting_lookup", "Loads staff dropdown filter in IncentivesDashboardView when permitted.", "IncentivesDashboardView.tsx", { condition: "Optional staff selector dropdown" }),
    rel(["branches.view"], "supporting_lookup", "Loads branch dropdown filter in IncentivesDashboardView when permitted.", "IncentivesDashboardView.tsx", { condition: "Optional branch selector dropdown" }),
    rel(["payroll.disburse"], "cross_module_workflow", "Required for paying out incentive recovery obligations on /incentives.", "backend/src/routers/incentives/incentives.routes.js"),
    rel(["payroll.reverse"], "cross_module_workflow", "Required for reversing incentive recovery obligation payouts on /incentives.", "backend/src/routers/incentives/incentives.routes.js"),
  ],

  "incentives.view.all": [
    rel(["incentives.view"], "or_alternative", "Shares read access on /incentives with incentives.view (unlocks all-staff scope).", "incentives.routes.js"),
    rel(["employees.view"], "supporting_lookup", "Optional staff filter dropdown in IncentivesDashboardView.", "IncentivesDashboardView.tsx"),
    rel(["branches.view"], "supporting_lookup", "Optional branch filter dropdown in IncentivesDashboardView.", "IncentivesDashboardView.tsx"),
  ],

  "attendance.view": [
    rel(["attendance.punch"], "action_permission", "Enables recording manual/assisted staff punches from /attendance.", "backend/src/routers/attendance/attendance.router.js:44"),
    rel(["attendance.adjust"], "action_permission", "Enables adjusting attendance logs, device mappings, and provider configs.", "backend/src/routers/attendance/attendance.router.js:51-107"),
    rel(["employees.view"], "cross_module_workflow", "Shares Employee Details Attendance Device IDs tab context when inspecting a staff profile.", "EmployeeAttendanceTab.tsx:36; useAttendance.ts:124", { condition: "Only when opening /employees/[employeeId] Attendance tab" }),
  ],
  "attendance.punch": [
    rel(["attendance.view"], "page_access", "Opening /attendance workspace requires attendance.view.", "routePermissions.ts (/attendance)"),
  ],
  "attendance.adjust": [
    rel(["attendance.view", "employees.view"], "page_access", "Adjusting attendance records happens in /attendance (attendance.view) or Employee Attendance tab (employees.view + attendance.view).", "routePermissions.ts (/attendance); EmployeeAttendanceTab.tsx:33", { semantics: "OR" }),
  ],

  "payroll.view": [
    rel(["employees.view"], "supporting_lookup", "Loads employee directory context in payroll calculations and Employee Details link.", "payroll.routes.js; EmployeeDetailsPage.tsx"),
    rel(["payroll.structure.manage"], "action_permission", "Enables managing salary structures on /payroll and Employee Details Payroll tab.", "EmployeePayrollTab.tsx"),
    rel(["payroll.calculate"], "action_permission", "Enables initializing payroll periods and running wage calculations.", "payroll.routes.js"),
    rel(["payroll.approve"], "action_permission", "Enables approving draft payroll runs.", "payroll.routes.js"),
    rel(["payroll.disburse"], "action_permission", "Enables paying finalized payroll records and incentive recovery payouts.", "payroll.routes.js; incentives.routes.js"),
    rel(["payroll.adjust"], "action_permission", "Enables adding authorized adjustments to draft payroll runs.", "payroll.routes.js:74"),
    rel(["payroll.reverse"], "action_permission", "Enables reversing finalized payroll or recovery payments.", "payroll.routes.js:122; incentives.routes.js:236"),
    rel(["payroll.export"], "action_permission", "Enables exporting payslip PDFs and payroll reports.", "payroll.routes.js:145"),
  ],
  "payroll.structure.manage": [
    rel(["payroll.view", "employees.view"], "page_access", "Managed from /payroll (payroll.view) or Employee Details Payroll tab (employees.view + payroll.view).", "EmployeePayrollTab.tsx:45-46; payroll.routes.js:28", { semantics: "OR" }),
  ],
  "payroll.calculate": [
    rel(["payroll.view"], "page_access", "Opening /payroll workspace requires payroll.view.", "routePermissions.ts (/payroll)"),
  ],
  "payroll.approve": [
    rel(["payroll.view"], "page_access", "Opening /payroll workspace requires payroll.view.", "routePermissions.ts (/payroll)"),
  ],
  "payroll.disburse": [
    rel(["payroll.view", "incentives.view", "incentives.view.all"], "page_access", "Used for salary payout on /payroll (payroll.view) and recovery obligation payout on /incentives (incentives.view OR incentives.view.all).", "payroll.routes.js:98-114; incentives.routes.js:205-229", { semantics: "OR" }),
  ],
  "payroll.adjust": [
    rel(["payroll.view"], "page_access", "Opening /payroll workspace requires payroll.view.", "routePermissions.ts (/payroll)"),
  ],
  "payroll.reverse": [
    rel(["payroll.view", "incentives.view", "incentives.view.all"], "page_access", "Used for payroll reversal on /payroll and recovery payout reversal on /incentives.", "payroll.routes.js:122; incentives.routes.js:232-239", { semantics: "OR" }),
  ],
  "payroll.export": [
    rel(["payroll.view"], "page_access", "Opening /payroll workspace requires payroll.view.", "routePermissions.ts (/payroll)"),
  ],

  "campaigns.view": [
    rel(
      ["finance.view"],
      "or_alternative",
      "UNRESOLVED PO DECISION: GET /api/v1/marketing/campaigns* currently accepts campaigns.view OR finance.view.",
      "backend/src/routers/marketing/campaign.routes.js; CampaignAttributionView.tsx",
      {
        status: "pending_product_decision",
        condition: "Pending Product Owner confirmation",
      },
    ),
    rel(["campaigns.send"], "action_permission", "Enables creating/launching campaigns via POST /api/v1/marketing/campaigns.", "campaign.routes.js"),
  ],

  "campaigns.send": [
    rel(
      ["campaigns.view", "finance.view"],
      "page_access",
      "Opening /marketing/campaigns to launch campaigns requires campaigns.view OR finance.view.",
      "frontend/src/lib/permissions/routePermissions.ts:51-52",
      { status: "pending_product_decision" },
    ),
  ],

  "notifications.templates.view": [
    rel(["notifications.templates.update"], "action_permission", "Enables saving template edits inside /notifications Templates tab.", "NotificationsWorkspace.tsx"),
    rel(["logs.view"], "or_alternative", "Shares /notifications route access with logs.view and notifications.automations.manage.", "routePermissions.ts (/notifications)"),
  ],

  "notifications.automations.manage": [
    rel(["logs.view"], "or_alternative", "Shares /notifications route access; each tab enforces its own permission.", "routePermissions.ts (/notifications)"),
  ],

  "settings.view": [
    rel(["settings.update"], "action_permission", "Enables saving organization/branch settings, holidays, and leave policies on /settings.", "settings.routes.js"),
    rel(["settings.backups"], "action_permission", "Unlocks the Exports & Backups tab inside /settings.", "SettingsWorkspace.tsx:44"),
    rel(["organizations.view"], "or_alternative", "Co-authorized with settings.view on GET /settings/organization.", "settings.routes.js:40-44"),
    rel(["employees.leaves.view"], "or_alternative", "Co-authorized with settings.view on GET /settings/leave-policies.", "settings.routes.js"),
  ],

  "settings.update": [
    rel(["settings.view"], "page_access", "Entering /settings UI requires settings.view.", "routePermissions.ts:56"),
    rel(["organizations.update"], "or_alternative", "Co-authorized with settings.update on PUT /settings/organization.", "settings.routes.js:46-51"),
  ],

  "settings.backups": [
    rel(["settings.view"], "page_access", "Entering /settings to view the Exports & Backups tab requires settings.view.", "SettingsWorkspace.tsx:44"),
  ],

  "loyalty.view": [
    rel(["customers.view"], "supporting_lookup", "CustomerSelector dropdown on /loyalty uses customers.view.", "LoyaltyView.tsx"),
    rel(["loyalty.configure"], "action_permission", "Enables updating loyalty program rules on /loyalty.", "loyalty.router.js"),
    rel(["loyalty.adjust"], "action_permission", "Enables manual points adjustments on /loyalty and Customer Details.", "loyalty.router.js"),
  ],
  "loyalty.configure": [
    rel(["loyalty.view"], "page_access", "Opening /loyalty workspace requires loyalty.view.", "routePermissions.ts (/loyalty)"),
  ],
  "loyalty.adjust": [
    rel(["loyalty.view", "customers.view"], "page_access", "Manual points adjustments are performed on /loyalty (loyalty.view) or Customer Details Loyalty tab (customers.view).", "LoyaltyView.tsx; CustomerLoyaltyTab.tsx:18", { semantics: "OR" }),
  ],
});

const mergeFormalDependencies = (permissionName, context = {}) => {
  const deps = resolvePermissionDependencies(permissionName, context);
  const formalItems = [];

  for (const edge of deps.mandatory || []) {
    formalItems.push({
      sourceKey: permissionName,
      anyOf: (edge.anyOf || []).map((a) => ({
        key: a.key,
        name: a.name,
        module: CANONICAL_INDEX.get(a.key)?.module || a.name.split(": ")[0] || "General",
      })),
      category: RELATIONSHIP_CATEGORIES.FORMAL_MANDATORY,
      relationshipLabel: CATEGORY_LABELS.formal_mandatory,
      formalClassification: "mandatory",
      reason: edge.reason,
      evidence: "backend/src/config/permissions.js (APPROVED_DEPENDENCY_EDGES)",
      ...(edge.unavailableImpact ? { unavailableImpact: edge.unavailableImpact } : {}),
      semantics: edge.anyOf.length > 1 ? "OR" : "SINGLE",
      status: "verified",
      selectable: true,
    });
  }

  for (const edge of deps.conditional || []) {
    formalItems.push({
      sourceKey: permissionName,
      anyOf: (edge.anyOf || []).map((a) => ({
        key: a.key,
        name: a.name,
        module: CANONICAL_INDEX.get(a.key)?.module || a.name.split(": ")[0] || "General",
      })),
      category: RELATIONSHIP_CATEGORIES.FORMAL_CONDITIONAL,
      relationshipLabel: CATEGORY_LABELS.formal_conditional,
      formalClassification: "conditional",
      reason: edge.reason,
      evidence: "backend/src/config/permissions.js (CONDITION_RESOLVERS)",
      conditionId: edge.conditionId,
      conditionActive: edge.conditionActive,
      conditionSource: edge.conditionSource,
      ...(edge.unavailableImpact ? { unavailableImpact: edge.unavailableImpact } : {}),
      semantics: edge.anyOf.length > 1 ? "OR" : "SINGLE",
      status: edge.conditionActive === null ? "unresolved" : "verified",
      selectable: true,
    });
  }

  for (const edge of deps.advisory || []) {
    formalItems.push({
      sourceKey: permissionName,
      anyOf: (edge.anyOf || []).map((a) => ({
        key: a.key,
        name: a.name,
        module: CANONICAL_INDEX.get(a.key)?.module || a.name.split(": ")[0] || "General",
      })),
      category: RELATIONSHIP_CATEGORIES.ADVISORY,
      relationshipLabel: CATEGORY_LABELS.advisory,
      formalClassification: "advisory",
      reason: edge.reason,
      evidence: "backend/src/config/permissions.js (APPROVED_DEPENDENCY_EDGES)",
      ...(edge.unavailableImpact ? { unavailableImpact: edge.unavailableImpact } : {}),
      semantics: edge.anyOf.length > 1 ? "OR" : "SINGLE",
      status: "verified",
      selectable: true,
    });
  }

  return formalItems;
};

export const resolvePermissionRelationships = (permissionName, context = {}) => {
  const formal = mergeFormalDependencies(permissionName, context);
  const curated = (PERMISSION_RELATIONSHIPS[permissionName] || []).map((item) => ({
    sourceKey: permissionName,
    ...item,
    anyOf: (item.anyOf || []).map((targetKey) => {
      const target = CANONICAL_INDEX.get(targetKey);
      return {
        key: targetKey,
        name: target ? target.name : targetKey,
        module: target ? target.module : "General",
      };
    }),
  }));

  // Combine formal role-level dependencies with verified broader relationships,
  // avoiding duplicate (sorted anyOf + category) entries while preserving distinct categories.
  const combined = [...formal];
  const seen = new Set(
    formal.map(
      (f) => `${f.category}:${f.anyOf.map((a) => a.key).sort().join("|")}`,
    ),
  );

  for (const item of curated) {
    const sig = `${item.category}:${item.anyOf.map((a) => a.key).sort().join("|")}`;
    // Skip if formal edge already covers the exact same target under formal_conditional + endpoint_and
    const formalSigMatch = formal.some(
      (f) =>
        f.anyOf.map((a) => a.key).sort().join("|") ===
          item.anyOf.map((a) => a.key).sort().join("|") &&
        f.formalClassification === item.formalClassification &&
        f.conditionId === item.conditionId,
    );
    if (!seen.has(sig) && !formalSigMatch) {
      seen.add(sig);
      combined.push(item);
    }
  }

  return combined;
};

export const getFullRelationshipCatalog = (context = {}) => {
  const relationshipsByPermission = {};
  const permissionsIndex = {};

  for (const perm of CANONICAL_PERMISSIONS) {
    permissionsIndex[perm.name] = {
      key: perm.name,
      name: `${perm.module}: ${perm.action}`,
      module: perm.module,
      description: perm.description,
      isCanonical: true,
      dependencies: resolvePermissionDependencies(perm.name, context),
      relationships: resolvePermissionRelationships(perm.name, context),
    };
    relationshipsByPermission[perm.name] = permissionsIndex[perm.name].relationships;
  }

  return {
    relationshipsByPermission,
    permissionsIndex,
  };
};

export const validateRelationshipRegistry = () => {
  const errors = [];
  const validCategories = new Set(Object.values(RELATIONSHIP_CATEGORIES));
  const validStatuses = new Set(["verified", "unresolved", "pending_product_decision"]);

  for (const [sourceKey, items] of Object.entries(PERMISSION_RELATIONSHIPS)) {
    if (!CANONICAL_INDEX.has(sourceKey)) {
      errors.push(`Unknown sourceKey '${sourceKey}' in PERMISSION_RELATIONSHIPS`);
    }
    const seenSigs = new Set();
    for (const item of items) {
      if (!validCategories.has(item.category)) {
        errors.push(`Invalid category '${item.category}' on '${sourceKey}'`);
      }
      if (!validStatuses.has(item.status)) {
        errors.push(`Invalid status '${item.status}' on '${sourceKey}'`);
      }
      if (!Array.isArray(item.anyOf) || item.anyOf.length === 0) {
        errors.push(`Empty anyOf on '${sourceKey}'`);
        continue;
      }
      const sig = `${item.category}:${[...item.anyOf].sort().join("|")}`;
      if (seenSigs.has(sig)) {
        errors.push(`Duplicate relationship '${sig}' on '${sourceKey}'`);
      }
      seenSigs.add(sig);
      for (const targetKey of item.anyOf) {
        if (targetKey === sourceKey) {
          errors.push(`Self-relationship targetKey '${targetKey}' on '${sourceKey}'`);
        }
        if (!CANONICAL_INDEX.has(targetKey)) {
          errors.push(`Unknown targetKey '${targetKey}' on '${sourceKey}'`);
        }
      }
    }
  }
  return errors;
};
