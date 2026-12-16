import { describe, expect, it, jest, beforeEach, afterEach } from "@jest/globals";
import mongoose from "mongoose";
import { DashboardOverviewService } from "../../services/dashboard/dashboardOverview.service.js";
const dashboardOverviewService = new DashboardOverviewService();
import { Invoice } from "../../models/billing/invoice.model.js";
import { Payment } from "../../models/billing/payment.model.js";
import { Appointment } from "../../models/appointments/appointment.model.js";
import { Customer } from "../../models/customers/customer.model.js";
import { Branch } from "../../models/branches/branch.model.js";
import { Organization } from "../../models/organizations/organization.model.js";
import { RefundCase } from "../../models/billing/refundCase.model.js";

describe("DashboardOverviewService — Unit Regression Tests", () => {
  const orgId = new mongoose.Types.ObjectId().toString();
  const branchId = new mongoose.Types.ObjectId().toString();
  const baseQuery = { startDate: "2026-11-01", endDate: "2026-11-30" };

  beforeEach(() => {
    jest.spyOn(Organization, "findById").mockReturnValue({
      select: jest.fn().mockResolvedValue({ timezone: "Asia/Kolkata" }),
    });
    jest.spyOn(Branch, "findOne").mockReturnValue({
      select: jest.fn().mockResolvedValue({ name: "Main Branch" }),
    });
    jest.spyOn(Branch, "find").mockReturnValue({
      select: jest.fn().mockResolvedValue([{ _id: branchId, name: "Main Branch" }]),
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("1. Permission-based database query gating", () => {
    it("does not execute Invoice.aggregate when billing.view is missing", async () => {
      const invoiceSpy = jest.spyOn(Invoice, "aggregate").mockResolvedValue([]);
      jest.spyOn(Payment, "aggregate").mockResolvedValue([]);
      jest.spyOn(RefundCase, "aggregate").mockResolvedValue([]);
      jest.spyOn(Appointment, "aggregate").mockResolvedValue([]);
      jest.spyOn(Customer, "countDocuments").mockResolvedValue(0);
      jest.spyOn(Customer, "aggregate").mockResolvedValue([]);
      jest.spyOn(Appointment, "aggregate").mockResolvedValue([]);
      jest.spyOn(Customer, "countDocuments").mockResolvedValue(0);
      jest.spyOn(Customer, "aggregate").mockResolvedValue([]);

      await dashboardOverviewService.getOverview(orgId, branchId, baseQuery, [
        "dashboard.view",
        "payments.view",
        "appointments.view",
      ]);

      expect(invoiceSpy).not.toHaveBeenCalled();
    });

    it("does not execute Payment.aggregate or RefundCase.aggregate when payments.view is missing", async () => {
      jest.spyOn(Invoice, "aggregate").mockResolvedValue([]);
      const paymentSpy = jest.spyOn(Payment, "aggregate").mockResolvedValue([]);
      const refundSpy = jest.spyOn(RefundCase, "aggregate").mockResolvedValue([]);
      jest.spyOn(Appointment, "aggregate").mockResolvedValue([]);
      jest.spyOn(Customer, "countDocuments").mockResolvedValue(0);
      jest.spyOn(Customer, "aggregate").mockResolvedValue([]);

      await dashboardOverviewService.getOverview(orgId, branchId, baseQuery, [
        "dashboard.view",
        "billing.view",
        "appointments.view",
        "customers.view",
      ]);

      expect(paymentSpy).not.toHaveBeenCalled();
      expect(refundSpy).not.toHaveBeenCalled();
    });

    it("does not execute Appointment.aggregate when appointments.view is missing", async () => {
      jest.spyOn(Invoice, "aggregate").mockResolvedValue([]);
      jest.spyOn(Payment, "aggregate").mockResolvedValue([]);
      jest.spyOn(RefundCase, "aggregate").mockResolvedValue([]);
      jest.spyOn(Appointment, "aggregate").mockResolvedValue([]);
      jest.spyOn(Customer, "countDocuments").mockResolvedValue(0);
      jest.spyOn(Customer, "aggregate").mockResolvedValue([]);
      const apptSpy = jest.spyOn(Appointment, "aggregate").mockResolvedValue([]);
      jest.spyOn(Customer, "countDocuments").mockResolvedValue(0);
      jest.spyOn(Customer, "aggregate").mockResolvedValue([]);

      await dashboardOverviewService.getOverview(orgId, branchId, baseQuery, [
        "dashboard.view",
        "billing.view",
        "payments.view",
        "customers.view",
      ]);

      expect(apptSpy).not.toHaveBeenCalled();
    });

    it("does not execute Customer queries when customers.view is missing", async () => {
      jest.spyOn(Invoice, "aggregate").mockResolvedValue([]);
      jest.spyOn(Payment, "aggregate").mockResolvedValue([]);
      jest.spyOn(RefundCase, "aggregate").mockResolvedValue([]);
      jest.spyOn(Appointment, "aggregate").mockResolvedValue([]);
      jest.spyOn(Customer, "countDocuments").mockResolvedValue(0);
      jest.spyOn(Customer, "aggregate").mockResolvedValue([]);
      jest.spyOn(Appointment, "aggregate").mockResolvedValue([]);
      const custCountSpy = jest.spyOn(Customer, "countDocuments").mockResolvedValue(0);
      const custAggSpy = jest.spyOn(Customer, "aggregate").mockResolvedValue([]);

      await dashboardOverviewService.getOverview(orgId, branchId, baseQuery, [
        "dashboard.view",
        "billing.view",
        "payments.view",
        "appointments.view",
      ]);

      expect(custCountSpy).not.toHaveBeenCalled();
      expect(custAggSpy).not.toHaveBeenCalled();
    });
  });

  describe("2. Customer newVsReturning same-population accuracy", () => {
    it("derives new and returning from period-active customers with 1 vs 2+ lifetime finalized invoices", async () => {
      jest.spyOn(Invoice, "aggregate").mockResolvedValue([]);
      jest.spyOn(Payment, "aggregate").mockResolvedValue([]);
      jest.spyOn(RefundCase, "aggregate").mockResolvedValue([]);
      jest.spyOn(Appointment, "aggregate").mockResolvedValue([]);
      jest.spyOn(Customer, "countDocuments").mockResolvedValue(10); // created in period (different population)
      jest.spyOn(Customer, "aggregate").mockResolvedValue([]);

      // Mock repeatCustomerStats (called as 3rd Invoice.aggregate when only customers.view is granted)
      Invoice.aggregate.mockResolvedValueOnce([
        { totalCustomers: 5, repeatCustomers: 2 },
      ]);

      const res = await dashboardOverviewService.getOverview(orgId, branchId, baseQuery, [
        "dashboard.view",
        "customers.view",
      ]);

      expect(res.customers.newVsReturning).toEqual({
        new: 3,
        returning: 2,
      });
      expect(res.customers.newVsReturning.new + res.customers.newVsReturning.returning).toBe(5);
    });
  });

  describe("3. Financial calculations (netSales, collections, refunds, netCollections)", () => {
    it("does not double-subtract refunds from netSales and computes netCollections = collections - refunds", async () => {
      jest
        .spyOn(Invoice, "aggregate")
        .mockResolvedValueOnce([{ grossSales: 5000, discountsTotal: 500, netSales: 4500, invoiceCount: 2 }]) // curInvoiceAgg
        .mockResolvedValueOnce([]) // prevInvoiceAgg
        .mockResolvedValueOnce([{ totalOutstanding: 1200, count: 1 }]) // outstandingAgg
        .mockResolvedValue([]); // trend/topServices/retail

      jest
        .spyOn(Payment, "aggregate")
        .mockResolvedValueOnce([
          { _id: "payment", totalAmount: 3300, count: 2 },
          { _id: "refund", totalAmount: 500, count: 1 },
        ])
        .mockResolvedValue([]);

      jest.spyOn(RefundCase, "aggregate").mockResolvedValue([]);
      jest.spyOn(Appointment, "aggregate").mockResolvedValue([]);
      jest.spyOn(Customer, "countDocuments").mockResolvedValue(0);
      jest.spyOn(Customer, "aggregate").mockResolvedValue([]);

      const res = await dashboardOverviewService.getOverview(orgId, branchId, baseQuery, [
        "dashboard.view",
        "billing.view",
        "payments.view",
      ]);

      expect(res.kpis.grossSales.current).toBe(5000);
      expect(res.kpis.netSales.current).toBe(4500);
      expect(res.kpis.collections.current).toBe(3300);
      expect(res.kpis.refunds.current).toBe(500);
      expect(res.kpis.netCollections.current).toBe(2800);
      expect(res.kpis.outstandingReceivables.current).toBe(1200);
    });
  });
});
