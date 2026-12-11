/* tslint:disable */
/* eslint-disable */

export function answer(request_hex: string, offer_text: string, offer_secret_hex: string, routes_json: string, payment_hash_hex: string, created_at_secs: number, good_for_secs: number): string;

export function answer_code(request_hex: string, offer_secret_hex: string, routes_json: string, payment_hash_hex: string, created_at_secs: number, good_for_secs: number): string;

export function code_check(request_hex: string, offer_secret_hex: string): boolean;

export function code_make(secret_hex: string, first_code_text: string, amount_msat: number, description: string): string;

export function offer_facts(offer_text: string): string;

export function offer_make(secret_hex: string, routes_json: string, description: string): string;

export function packet_for(route_hex: string, field: number, value_hex: string, seed_hex: string, answer_route_hex: string): string;

export function payment_route_for_promise(provider_hex: string, channel_number: string, figures_json: string, seed_hex: string): string;

export function payment_route_naming(provider_hex: string, channel_number: string, payee_hex: string, figures_json: string, seed_hex: string): string;

export function refusal(words: string): string;

export function request_facts(request_hex: string): string;

export function route_ending_at(via_json: string, last_node_hex: string, path_id_hex: string, secret_hex: string): string;

export function route_from_parts(first_node_hex: string, path_key_hex: string, hops_json: string): string;

export function route_parts(route_hex: string): string;

export function static_invoice_facts(static_invoice_hex: string, offer_text: string): string;

export function version(): string;
