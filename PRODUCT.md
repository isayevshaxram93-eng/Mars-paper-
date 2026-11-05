# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

Must work well on both desktop computers and smartphones (responsive web, not a native app).

## Stack

delegated: the user asked for a recommendation. Not chosen yet; decide when the first surface is scoped, and record the choice and its reason here.

## Users

Staff of a paper trading and cutting company, using the system at work:

- **Business owner:** oversight of the whole business.
- **Chief manager:** runs operations across departments.
- **Managers:** handle customer orders and coordinate work.
- **Cutting operators:** carry out cutting operations and report production.
- **Warehouse staff:** manage paper rolls, sheet stock, and warehouse balances.

Open: exact permissions per role, which roles work mainly on smartphones (likely operators and warehouse staff on the floor) versus desktop, and how often each role uses the system.

## Product Purpose

Mars Paper is a web-based management system for a paper trading and cutting company. It brings into one place:

- paper roll inventory
- sheet inventory
- customer orders
- cutting operations
- production tracking
- warehouse balances
- employees
- reporting

Open: what success means in measurable terms (for example fewer stock errors or faster order turnaround).

## Positioning

Built specifically for paper trading and cutting. It models the domain directly (rolls, sheets, cutting from roll to sheet, warehouse balances) rather than being a generic ERP or admin tool adapted to paper.

## Operating Context

- Office work: managers, the chief manager, and the owner handle orders, oversight, and reports, mostly on computers.
- Production floor and warehouse: cutting operators and warehouse staff record operations and stock movements, where smartphones are likely.
- The core physical workflow links paper rolls → cutting operations → sheet inventory → customer orders, with warehouse balances changing at each step.

Open: whether there are multiple warehouses or sites, which units are used (weight, length, sheet count, format), and whether barcodes or labels are used.

## Capabilities and Constraints

Confirmed modules: paper rolls, sheet inventory, customer orders, cutting operations, production tracking, warehouse balances, employees, reporting.

Constraints:
- Responsive web app, usable on computers and smartphones.
- Interface must be fast and simple to use in daily work.

Open: data model details (paper grades, grammage, roll and sheet dimensions), role-based access rules, interface language(s), integrations (accounting, existing spreadsheets), and data migration from current records. No code exists yet (as of 2026-11-04).

## Brand Commitments

- **Name:** Mars Paper.
- **Required qualities (stated by the user):** professional, modern, simple, fast, convenient on computers and smartphones.

No logo, brand guidelines, or defined voice exist yet.

## Evidence on Hand

None. No real inventory, orders, customers, employees, or production data have been provided. Future work must not invent any of these; use clearly labelled placeholder data instead.

## Product Principles

1. Speak the paper trade: use the company's own terms and model rolls, sheets, and cuts directly, not generic "items" and "tasks".
2. Each role sees its job: operators and warehouse staff get fast, focused screens for their tasks; managers and the owner get overview and reporting.
3. Stock must always be correct: every cut, receipt, and shipment updates balances in a way people can trace.
4. Fast in daily use: common actions take few steps, on a phone as easily as on a desktop.
5. Truth over polish: never fabricate data or claims to make a screen look finished.
