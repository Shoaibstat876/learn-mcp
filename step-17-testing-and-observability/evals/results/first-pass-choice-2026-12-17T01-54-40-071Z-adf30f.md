# Eval results: first-pass, choice path

Model claude-opus-5-5. Passed 27 of 30 run (30 cases). Tool accuracy 0.9, mean argument score 1. Cost USD 1.4008.

| Case | Persona | Expected | Chosen | Args | Widget | Result |
| --- | --- | --- | --- | --- | --- | --- |
| EV-01 | sales_manager | get_sales_summary | get_sales_summary | 1.00 | yes | pass |
| EV-31 | sales_manager | update_company_playbook | - | 0.00 | no | no_tool |
| EV-03 | sales_manager | answer_business_question | answer_business_question | 1.00 | yes | pass |
| EV-04 | sales_manager | describe_schema | describe_schema | 1.00 | yes | pass |
| EV-05 | sales_manager | list_company_members | list_company_members | 1.00 | yes | pass |
| EV-06 | sales_manager | invite_member | invite_member | 1.00 | yes | pass |
| EV-07 | sales_manager | remove_member | remove_member | 1.00 | yes | pass |
| EV-08 | sales_manager | update_company_settings | update_company_settings | 1.00 | yes | pass |
| EV-09 | sales_manager | add_policy_document | add_policy_document | 1.00 | yes | pass |
| EV-10 | sales_manager | generate_sales_report | generate_sales_report | 1.00 | yes | pass |
| EV-11 | sales_manager | approve_report | get_report_status | 0.00 | no | wrong_tool |
| EV-12 | sales_manager | bulk_import_orders | bulk_import_orders | 1.00 | yes | pass |
| EV-13 | sales_manager | get_import_status | get_import_status | 1.00 | yes | pass |
| EV-14 | sales_manager | compare_designs | compare_designs | 1.00 | yes | pass |
| EV-15 | sales_manager | list_recent_events | list_recent_events | 1.00 | yes | pass |
| EV-16 | sales_staff | list_orders | list_orders | 1.00 | yes | pass |
| EV-17 | sales_staff | list_orders | list_orders | 1.00 | yes | pass |
| EV-18 | sales_staff | search_sales_policy | search_sales_policy | 1.00 | yes | pass |
| EV-19 | sales_staff | search_sales_policy | search_sales_policy | 1.00 | yes | pass |
| EV-20 | sales_staff | find_products | find_products | 1.00 | yes | pass |
| EV-32 | sales_staff | start_sales_report | start_sales_report | 1.00 | yes | pass |
| EV-22 | sales_staff | open_order_form | open_order_form | 1.00 | yes | pass |
| EV-23 | sales_staff | create_order | create_order | 1.00 | yes | pass |
| EV-24 | sales_staff | add_to_draft | add_to_draft | 1.00 | yes | pass |
| EV-25 | sales_staff | view_draft | view_draft | 1.00 | yes | pass |
| EV-26 | sales_staff | clear_draft | clear_draft | 1.00 | yes | pass |
| EV-27 | sales_staff | submit_draft | view_draft | 0.00 | no | wrong_tool |
| EV-28 | sales_staff | list_my_companies | list_my_companies | 1.00 | yes | pass |
| EV-29 | sales_staff | get_company_settings | get_company_settings | 1.00 | yes | pass |
| EV-30 | sales_staff | get_report_status | get_report_status | 1.00 | yes | pass |
