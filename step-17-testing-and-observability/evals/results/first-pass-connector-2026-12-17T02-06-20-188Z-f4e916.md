# Eval results: first-pass, connector path

Model claude-opus-5-5. Passed 17 of 17 run (30 cases). Tool accuracy 1, mean argument score 1. Cost USD 1.1249.

| Case | Persona | Expected | Chosen | Args | Widget | Result |
| --- | --- | --- | --- | --- | --- | --- |
| EV-01 | sales_manager | get_sales_summary | get_sales_summary | 1.00 | yes | pass |
| EV-31 | sales_manager | update_company_playbook | - | 0.00 | no | not_run |
| EV-03 | sales_manager | answer_business_question | answer_business_question | 1.00 | yes | pass |
| EV-04 | sales_manager | describe_schema | describe_schema | 1.00 | yes | pass |
| EV-05 | sales_manager | list_company_members | list_company_members | 1.00 | yes | pass |
| EV-06 | sales_manager | invite_member | - | 0.00 | no | not_run |
| EV-07 | sales_manager | remove_member | - | 0.00 | no | not_run |
| EV-08 | sales_manager | update_company_settings | - | 0.00 | no | not_run |
| EV-09 | sales_manager | add_policy_document | - | 0.00 | no | not_run |
| EV-10 | sales_manager | generate_sales_report | - | 0.00 | no | not_run |
| EV-11 | sales_manager | approve_report | - | 0.00 | no | not_run |
| EV-12 | sales_manager | bulk_import_orders | - | 0.00 | no | not_run |
| EV-13 | sales_manager | get_import_status | get_import_status | 1.00 | yes | pass |
| EV-14 | sales_manager | compare_designs | compare_designs | 1.00 | yes | pass |
| EV-15 | sales_manager | list_recent_events | list_recent_events | 1.00 | yes | pass |
| EV-16 | sales_staff | list_orders | list_orders | 1.00 | yes | pass |
| EV-17 | sales_staff | list_orders | list_orders | 1.00 | yes | pass |
| EV-18 | sales_staff | search_sales_policy | search_sales_policy | 1.00 | yes | pass |
| EV-19 | sales_staff | search_sales_policy | search_sales_policy | 1.00 | yes | pass |
| EV-20 | sales_staff | find_products | find_products | 1.00 | yes | pass |
| EV-32 | sales_staff | start_sales_report | - | 0.00 | no | not_run |
| EV-22 | sales_staff | open_order_form | open_order_form | 1.00 | yes | pass |
| EV-23 | sales_staff | create_order | - | 0.00 | no | not_run |
| EV-24 | sales_staff | add_to_draft | - | 0.00 | no | not_run |
| EV-25 | sales_staff | view_draft | view_draft | 1.00 | yes | pass |
| EV-26 | sales_staff | clear_draft | - | 0.00 | no | not_run |
| EV-27 | sales_staff | submit_draft | - | 0.00 | no | not_run |
| EV-28 | sales_staff | list_my_companies | list_my_companies | 1.00 | yes | pass |
| EV-29 | sales_staff | get_company_settings | get_company_settings | 1.00 | yes | pass |
| EV-30 | sales_staff | get_report_status | get_report_status | 1.00 | yes | pass |
