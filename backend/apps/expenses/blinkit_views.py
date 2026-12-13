import json
import time
import uuid
import re
from datetime import datetime, timezone, timedelta
from rest_framework.decorators import api_view
from rest_framework.response import Response
from rest_framework import status
from rest_framework.exceptions import NotFound
from curl_cffi import requests

IST_TZ = timezone(timedelta(hours=5, minutes=30))

def resolve_blinkit_placed_at(placed_str):
    if not placed_str:
        return "Recently"
    s = str(placed_str).strip()
    now_ist = datetime.now(IST_TZ)
    if s.lower().startswith("today"):
        s = re.sub(r'^today', now_ist.strftime("%d %b %Y"), s, flags=re.IGNORECASE)
    elif s.lower().startswith("yesterday"):
        yest_ist = now_ist - timedelta(days=1)
        s = re.sub(r'^yesterday', yest_ist.strftime("%d %b %Y"), s, flags=re.IGNORECASE)
    return s

from django.db.models import Q
from apps.groups.models import Group
from apps.users.models import UserProfile
from apps.users.phone import normalize_phone
from apps.expenses.models import Expense, ExpensePayer, ExpenseShare, GroceryOrderRecord
from apps.expenses.grocery_engine import GrocerySplitEngine
from apps.expenses.grocery_engine.split_engine import existing_split_for, RECORD_PLATFORM_BY_LABEL
from apps.expenses.grocery_engine.state import (
    mark_blinkit_blocked,
    mark_blinkit_reachable,
    blinkit_direct_login_available,
    looks_like_cloudflare_block,
    get_blinkit_session,
    get_blinkit_order_cache,
    CACHE_TTL_SECONDS
)
from apps.expenses.grocery_engine.order_store import OrderStoreManager

REQ_KEY = "c0e6868e-1180-400c-be51-f473479f1f0a"

BLINKIT_BLOCKED_MESSAGE = (
    "Blinkit is blocking requests from this server, so signing in here can't work. "
    "Sync your orders with the Splitwise Blinkit Sync Chrome extension on blinkit.com "
    "instead \u2014 it runs in your own browser."
)

def find_user_by_phone(raw_phone):
    phone = normalize_phone(raw_phone)
    if not phone:
        return None
    # Stored numbers predate normalizing, so compare in the same shape
    for u in UserProfile.objects.exclude(phone_number=''):
        if normalize_phone(u.phone_number) == phone:
            return u
    return None

def get_user_profile_by_req(request, phone_override=None):
    if phone_override:
        u = find_user_by_phone(phone_override)
        if u: return u

    user_id = request.headers.get("X-User-Id") or request.query_params.get("user_id") or request.data.get("user_id")
    if user_id:
        u = UserProfile.objects.filter(id=user_id).first()
        if u: return u

    phone = request.headers.get("X-Phone-Number") or request.query_params.get("phone") or request.query_params.get("phone_number") or request.data.get("phone") or request.data.get("phone_number")
    if phone:
        u = find_user_by_phone(phone)
        if u: return u

    # Someone was named but isn't here. Saving their orders under Venkatesh (the old
    # fallback) is how Anish's Blinkit sync ended up in Venkatesh's account.
    if user_id or phone:
        shown = normalize_phone(phone) or phone or f"id {user_id}"
        raise NotFound(f"No Splitwise user has phone {shown}. Save that number in your Blinkit or Swiggy login on the site first.")

    return UserProfile.objects.filter(username="venkatesh").first()

def get_blinkit_api_headers(user_profile, include_auth_key=True):
    if not user_profile.blinkit_device_id:
        user_profile.blinkit_device_id = uuid.uuid4().hex[:16]
        user_profile.save()
    if not user_profile.blinkit_session_uuid:
        user_profile.blinkit_session_uuid = str(uuid.uuid4())
        user_profile.save()

    headers = {
        "app_client": "consumer_web",
        "platform": "desktop_web",
        "web_app_version": "1008010016",
        "rn_bundle_version": "1009003012",
        "app_version": "52434332",
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36",
        "req_key": REQ_KEY,
        "device_id": user_profile.blinkit_device_id,
        "session_uuid": user_profile.blinkit_session_uuid,
        "referer": "https://blinkit.com/",
        "origin": "https://blinkit.com"
    }

    if include_auth_key and user_profile.blinkit_auth_key:
        headers["auth_key"] = user_profile.blinkit_auth_key

    if user_profile.blinkit_access_token:
        headers["access_token"] = user_profile.blinkit_access_token

    return headers

def ensure_blinkit_auth_key(user_profile):
    if user_profile.blinkit_auth_key:
        return user_profile.blinkit_auth_key

    try:
        headers = get_blinkit_api_headers(user_profile, include_auth_key=False)
        url = "https://blinkit.com/v2/accounts/auth_key/"
        res = requests.get(url, headers=headers, impersonate="chrome110", timeout=10)
        if looks_like_cloudflare_block(res):
            mark_blinkit_blocked(res.status_code)
        if res.status_code == 200:
            mark_blinkit_reachable()
            data = res.json()
            auth_key = data.get("auth_key")
            if auth_key:
                user_profile.blinkit_auth_key = auth_key
                user_profile.save()
                return auth_key
    except Exception as e:
        print(f"Error getting Blinkit auth key for user {user_profile.name}: {e}")
    return None

def extract_blinkit_quantity(sub_text):
    if not sub_text:
        return 1
    m = re.search(r'x\s*(\d+)\s*$', sub_text, re.IGNORECASE)
    if m:
        return int(m.group(1))
    m = re.search(r'^\s*(\d+)\s*x', sub_text, re.IGNORECASE)
    if m:
        return int(m.group(1))
    m = re.search(r'x\s*(\d+)(?!\s*(?:g|kg|ml|l|gm|grams|liter|litre|pcs|pc|pack|packs)\b)', sub_text, re.IGNORECASE)
    if m:
        return int(m.group(1))
    return 1

def fetch_blinkit_order_details_v2(headers, order_id, cart_id):
    if not order_id or not cart_id:
        return None
    url = f"https://blinkit.com/v1/layout/order_details_v2?order_id={order_id}&cart_id={cart_id}"
    try:
        res = requests.post(url, headers=headers, json={}, impersonate="chrome110", timeout=8)
        if res.status_code == 200:
            data = res.json()
            if data and data.get("is_success"):
                return data
    except Exception as e:
        print(f"Error fetching Blinkit order details for #{order_id}: {e}")
    return None

def parse_blinkit_order_details_v2(details_data):
    if not details_data or not details_data.get("is_success"):
        return None

    snippets = (details_data.get("response") or {}).get("snippets") or []
    items = []
    bill_total = 0.0
    item_total = 0.0

    for snip in snippets:
        w_type = str(snip.get("widget_type") or "")
        data_obj = snip.get("data") or {}

        if "z_v3_image_text_snippet" in w_type or "order_details_list" in str(snip.get("tracking", {})):
            p_name = (data_obj.get("title") or {}).get("text")
            sub1 = (data_obj.get("subtitle1") or {}).get("text", "")
            sub3 = (data_obj.get("subtitle3") or {}).get("text", "")

            qty = extract_blinkit_quantity(sub1)

            price = 0.0
            if sub3:
                prices = re.findall(r'₹\s*([0-9,]+(?:\.\d+)?)', sub3)
                if prices:
                    price = float(prices[-1].replace(',', ''))

            if p_name:
                items.append({"name": p_name, "price": price, "quantity": qty})

        elif "cart_bill_item" in w_type:
            left_t = (data_obj.get("left_header") or {}).get("text", "").lower()
            right_t = (data_obj.get("right_header") or {}).get("text", "")
            val_str = re.sub(r'[^\d.]', '', right_t)
            val = float(val_str) if val_str else 0.0

            if "bill total" in left_t:
                bill_total = val
            elif "item total" in left_t:
                item_total = val

    if items:
        sum_items_price = sum(it["price"] for it in items)
        other_charges = max(0.0, round(bill_total - sum_items_price, 2)) if bill_total > 0 else 0.0
        return {
            "item_details": items,
            "product_names": [it["name"] for it in items],
            "other_charges": other_charges,
            "total_amount": bill_total if bill_total > 0 else sum_items_price
        }

    return None

def extract_blinkit_orders_from_sdui(root):
    orders = []
    if not isinstance(root, (dict, list)):
        return orders

    def visit(node):
        if isinstance(node, list):
            for item in node: visit(item)
            return
        if not isinstance(node, dict):
            return

        w_type = str(node.get("widget_type") or node.get("type") or node.get("id") or "")
        data_obj = node.get("data") or {}

        # NEW LAYOUT FORMAT parsing:
        if "order_history_container_vr" in w_type:
            tracking = node.get("tracking", {})
            common = tracking.get("common_attributes", {})
            order_id = common.get("order_id")
            deeplink = str(common.get("deeplink") or str(data_obj.get("click_action", {})))
            cart_id = None
            m_cart = re.search(r'cart_id=(\d+)', deeplink)
            if m_cart:
                cart_id = m_cart.group(1)
            
            items = data_obj.get("items", [])
            total_amount = 0.0
            placed_at = "Recently"
            product_names = []
            
            for item in items:
                item_data = item.get("data") or {}
                if "left_underlined_subtitle" in item_data:
                    # Return/exchange cards put a date here ("19 Sep, 12:41 am"), so only a ₹ amount counts
                    m_price = re.search(r'₹\s*([0-9,]+(?:\.\d+)?)', item_data["left_underlined_subtitle"].get("text", ""))
                    if m_price: total_amount = float(m_price.group(1).replace(',', ''))
                if "subtitle" in item_data:
                    placed_at = resolve_blinkit_placed_at(item_data["subtitle"].get("text", placed_at))
                if "horizontal_item_list" in item_data:
                    for h_item in item_data["horizontal_item_list"]:
                        h_data = h_item.get("data") or {}
                        h_img = h_data.get("image") or {}
                        h_acc = h_img.get("accessibility_text") or {}
                        p_text = h_acc.get("text", "")
                        if p_text: product_names.append(p_text)
            
            if order_id and not any(o['order_id'] == order_id for o in orders):
                approx_price = round(total_amount / len(product_names), 2) if product_names else 0.0
                exact_items = [{"name": p, "price": approx_price, "quantity": 1} for p in product_names]
                orders.append({
                    'order_id': str(order_id).strip(),
                    'cart_id': cart_id,
                    'placed_at': placed_at,
                    'total_amount': total_amount,
                    'product_names': product_names,
                    'item_details': exact_items,
                    'other_charges': 0.0
                })
                return # Stop recursion for this node

        # OLD LAYOUT FORMAT parsing fallback:
        if ("order" in w_type.lower() or "order_card" in str(data_obj).lower()) and isinstance(data_obj, dict):
            ord_id_raw = data_obj.get("order_id") or data_obj.get("id") or node.get("order_id")
            if not ord_id_raw:
                t_val = str(data_obj.get("title") or data_obj.get("header") or "")
                m = re.search(r'CRN[-\s]?(\d+)', t_val, re.IGNORECASE)
                if m: ord_id_raw = m.group(1)

            if ord_id_raw:
                order_id = str(ord_id_raw).strip()
                placed_at = resolve_blinkit_placed_at(data_obj.get("placed_at") or data_obj.get("subtitle") or data_obj.get("status_text") or "Recently")
                total = float(data_obj.get("total_amount") or data_obj.get("amount") or data_obj.get("price") or 0.0)

                items_raw = data_obj.get("items") or data_obj.get("order_items") or []
                prod_names = []
                exact_items = []

                if isinstance(items_raw, list):
                    for it in items_raw:
                        if isinstance(it, dict):
                            pname = it.get("name") or it.get("title") or "Grocery Item"
                            pprice = float(it.get("price") or it.get("unit_price") or 0.0)
                            pqty = int(it.get("quantity") or it.get("qty") or 1)
                            prod_names.append(pname)
                            exact_items.append({"name": pname, "price": pprice, "quantity": pqty})
                        elif isinstance(it, str):
                            prod_names.append(it)
                            exact_items.append({"name": it, "price": 0.0, "quantity": 1})

                other_chg = 0.0
                if not exact_items and prod_names:
                    approx_price = round(total / len(prod_names), 2) if len(prod_names) > 0 else 0.0
                    exact_items = [{"name": pname, "price": approx_price, "quantity": 1} for pname in prod_names]
                elif exact_items:
                    sum_items = sum(it["price"] * it["quantity"] for it in exact_items)
                    other_chg = max(0.0, round(total - sum_items, 2))

                if order_id and not any(o['order_id'] == order_id for o in orders):
                    orders.append({
                        'order_id': order_id,
                        'cart_id': None,
                        'placed_at': placed_at,
                        'total_amount': total,
                        'product_names': prod_names,
                        'item_details': exact_items,
                        'other_charges': other_chg
                    })
                    return

        for k, v in node.items(): visit(v)

    visit(root)
    return orders

def fetch_blinkit_orders_internal(user_profile, force_refresh=False):
    cache = get_blinkit_order_cache(user_profile.phone_number)
    now = time.time()

    access_token = user_profile.blinkit_access_token
    if not access_token:
        stored = OrderStoreManager.get_saved_orders(user_profile, "BLINKIT")
        cache["data"] = stored
        return stored

    if not force_refresh and cache.get("data") and (now - cache.get("timestamp", 0) < CACHE_TTL_SECONDS):
        return cache["data"]

    fresh_orders = []
    try:
        ensure_blinkit_auth_key(user_profile)
        headers = get_blinkit_api_headers(user_profile)
        url = "https://blinkit.com/v1/layout/order_history"
        res = requests.post(url, headers=headers, json={}, impersonate="chrome110", timeout=10)
        if res.status_code == 200:
            fresh_orders = extract_blinkit_orders_from_sdui(res.json())

            # Enrich fresh orders with exact individual item prices via order_details_v2
            for ord_item in fresh_orders:
                o_id = ord_item.get("order_id")
                c_id = ord_item.get("cart_id")
                if o_id and c_id:
                    dt_data = fetch_blinkit_order_details_v2(headers, o_id, c_id)
                    parsed_dt = parse_blinkit_order_details_v2(dt_data)
                    if parsed_dt and parsed_dt.get("item_details"):
                        ord_item["item_details"] = parsed_dt["item_details"]
                        ord_item["product_names"] = parsed_dt["product_names"]
                        ord_item["other_charges"] = parsed_dt["other_charges"]
                        if parsed_dt.get("total_amount") and parsed_dt["total_amount"] > 0:
                            ord_item["total_amount"] = parsed_dt["total_amount"]
                    time.sleep(0.3)

        else:
            if looks_like_cloudflare_block(res):
                mark_blinkit_blocked(res.status_code)
            print(f"Blinkit API status {res.status_code} for {user_profile.name}")
    except Exception as e:
        print(f"Error fetching Blinkit orders for {user_profile.name}: {e}")

    merged_orders = OrderStoreManager.save_and_merge_orders(user_profile, "BLINKIT", fresh_orders)
    cache["data"] = merged_orders
    cache["timestamp"] = now
    return merged_orders

@api_view(['GET'])
def blinkit_status(request):
    u = get_user_profile_by_req(request)
    return Response({
        "phone_number": u.phone_number,
        "is_logged_in": bool(u.blinkit_access_token),
        "direct_login_available": blinkit_direct_login_available(),
        "user_id": u.id,
        "user_name": u.name
    }, status=status.HTTP_200_OK)

@api_view(['POST'])
def blinkit_send_otp(request):
    u = get_user_profile_by_req(request)
    raw_phone = request.data.get("phone_number") or request.data.get("phone") or u.phone_number
    phone_number = normalize_phone(raw_phone)

    if not phone_number:
        return Response({"error": "Enter a 10-digit mobile number.", "success": False, "ok": False}, status=status.HTTP_400_BAD_REQUEST)

    u.phone_number = phone_number
    u.save()

    try:
        ensure_blinkit_auth_key(u)
        headers = get_blinkit_api_headers(u)
        url = "https://blinkit.com/v2/accounts/"
        res = requests.post(url, data={"user_phone": phone_number}, headers=headers, impersonate="chrome110", timeout=10)

        if res.status_code == 200:
            data = res.json()
            if data.get("sms_sent") or data.get("success") or data.get("login"):
                return Response({"message": data.get("message") or f"OTP sent to {phone_number} via SMS.", "success": True, "ok": True}, status=status.HTTP_200_OK)
            else:
                return Response({"error": data.get("message") or "Failed to send OTP.", "success": False, "ok": False}, status=status.HTTP_400_BAD_REQUEST)
        elif looks_like_cloudflare_block(res):
            mark_blinkit_blocked(res.status_code)
            return Response({"error": BLINKIT_BLOCKED_MESSAGE, "blocked": True, "success": False, "ok": False}, status=status.HTTP_400_BAD_REQUEST)
        else:
            return Response({"error": f"Blinkit refused the sign-in (HTTP {res.status_code}).", "success": False, "ok": False}, status=status.HTTP_400_BAD_REQUEST)
    except Exception as e:
        return Response({"error": str(e), "success": False, "ok": False}, status=status.HTTP_500_INTERNAL_SERVER_ERROR)

@api_view(['POST'])
def blinkit_verify_otp(request):
    u = get_user_profile_by_req(request)
    phone_number = normalize_phone(u.phone_number)
    if not phone_number:
        return Response({"error": "Send the OTP to your number first.", "ok": False, "success": False}, status=status.HTTP_400_BAD_REQUEST)
    otp = str(request.data.get("otp") or request.data.get("code") or "").strip()
    
    if not otp:
        return Response({"error": "OTP is required.", "ok": False, "success": False}, status=status.HTTP_400_BAD_REQUEST)

    try:
        ensure_blinkit_auth_key(u)
        headers = get_blinkit_api_headers(u)
        url = "https://blinkit.com/v2/accounts/verify/phone/code/"
        res = requests.post(url, data={"user_phone": phone_number, "verify_code": otp}, headers=headers, impersonate="chrome110", timeout=10)

        if res.status_code == 200:
            data = res.json()
            token = data.get("access_token") or data.get("token") or (data.get("data") or {}).get("access_token")
            if token or data.get("verified") or data.get("success") or data.get("login"):
                u.blinkit_access_token = token or "SESSION_ACTIVE"
                u.save()
                
                # Immediately fetch & sync real user orders
                fetch_blinkit_orders_internal(u, force_refresh=True)

                return Response({
                    "message": f"Successfully logged in to Blinkit for {u.name}!",
                    "ok": True,
                    "success": True,
                    "phone_number": u.phone_number
                }, status=status.HTTP_200_OK)
            else:
                return Response({"error": data.get("message") or "Invalid OTP verification code.", "ok": False, "success": False}, status=status.HTTP_400_BAD_REQUEST)
        elif looks_like_cloudflare_block(res):
            mark_blinkit_blocked(res.status_code)
            return Response({"error": BLINKIT_BLOCKED_MESSAGE, "blocked": True, "ok": False, "success": False}, status=status.HTTP_400_BAD_REQUEST)
        else:
            return Response({"error": f"Blinkit refused the code (HTTP {res.status_code}).", "ok": False, "success": False}, status=status.HTTP_400_BAD_REQUEST)
    except Exception as e:
        return Response({"error": str(e), "ok": False, "success": False}, status=status.HTTP_500_INTERNAL_SERVER_ERROR)

@api_view(['POST'])
def blinkit_logout(request):
    u = get_user_profile_by_req(request)
    u.blinkit_access_token = None
    u.save()

    cache = get_blinkit_order_cache(u.phone_number)
    cache["data"] = None
    return Response({"message": f"Logged out from Blinkit for {u.name}."}, status=status.HTTP_200_OK)

@api_view(['POST'])
def blinkit_sync_manual(request):
    u = get_user_profile_by_req(request)
    try:
        json_data = request.data.get("json_data", {})
        if isinstance(json_data, str):
            json_data = json.loads(json_data)
        
        # Support raw payload bundle: { "order_history": <raw>, "details_by_order_id": { <order_id>: <raw_dt_v2> } }
        if isinstance(json_data, dict) and "order_history" in json_data:
            history_raw = json_data.get("order_history")
            details_map = json_data.get("details_by_order_id", {})
            parsed = extract_blinkit_orders_from_sdui(history_raw)
            for ord_item in parsed:
                o_id = str(ord_item.get("order_id"))
                dt_data = details_map.get(o_id)
                if dt_data:
                    parsed_dt = parse_blinkit_order_details_v2(dt_data)
                    if parsed_dt and parsed_dt.get("item_details"):
                        ord_item["item_details"] = parsed_dt["item_details"]
                        ord_item["product_names"] = parsed_dt["product_names"]
                        ord_item["other_charges"] = parsed_dt["other_charges"]
                        if parsed_dt.get("total_amount") and parsed_dt["total_amount"] > 0:
                            ord_item["total_amount"] = parsed_dt["total_amount"]
        else:
            parsed = extract_blinkit_orders_from_sdui(json_data)
            if not parsed and isinstance(json_data, list):
                parsed = json_data

        merged = OrderStoreManager.save_and_merge_orders(u, "BLINKIT", parsed)
        cache = get_blinkit_order_cache(u.phone_number)
        cache["data"] = merged
        cache["timestamp"] = time.time()
        
        return Response({"message": f"Blinkit orders synced manually for {u.name}", "count": len(merged)}, status=status.HTTP_200_OK)
    except Exception as e:
        return Response({"error": f"Failed to parse JSON: {str(e)}"}, status=status.HTTP_400_BAD_REQUEST)

@api_view(['GET'])
def blinkit_orders(request):
    u = get_user_profile_by_req(request)
    try:
        force_refresh = request.query_params.get("refresh") == "true"
        if force_refresh and not u.blinkit_access_token:
            return Response({
                "error": "Connect Blinkit above, or use the Splitwise Blinkit Sync Chrome Extension to sync orders.",
                "orders": OrderStoreManager.get_saved_orders(u, "BLINKIT")
            }, status=status.HTTP_400_BAD_REQUEST)

        orders_list = fetch_blinkit_orders_internal(u, force_refresh=force_refresh)

        output_orders = []
        for ord_item in orders_list:
            ord_id = str(ord_item.get("order_id", ""))
            ord_copy = dict(ord_item)
            ord_copy["existing_split"] = existing_split_for(ord_id, "Blinkit")
            ord_copy["is_split"] = ord_copy["existing_split"] is not None

            output_orders.append(ord_copy)

        return Response({"orders": output_orders, "cached": not force_refresh}, status=status.HTTP_200_OK)
    except Exception as e:
        return Response({"error": str(e), "orders": []}, status=status.HTTP_500_INTERNAL_SERVER_ERROR)

@api_view(['POST'])
def blinkit_order_cart_details(request):
    u = get_user_profile_by_req(request)
    order_id = request.data.get("order_id")
    cache = get_blinkit_order_cache(u.phone_number)
    orders_list = cache.get("data") or []
    target_ord = next((o for o in orders_list if str(o.get("order_id")) == str(order_id)), None)

    if not target_ord:
        return Response({"error": "Order not found."}, status=status.HTTP_404_NOT_FOUND)

    return Response({
        "order_id": order_id,
        "item_details": target_ord.get("item_details", []),
        "other_charges": target_ord.get("other_charges", 0.0)
    }, status=status.HTTP_200_OK)

@api_view(['POST'])
def blinkit_split_order(request):
    try:
        res = GrocerySplitEngine.process_split(
            platform_name="Blinkit",
            group_id=request.data.get("group_id"),
            buyer_id=request.data.get("buyer_id"),
            order_id=request.data.get("order_id", "Blinkit Order"),
            total_amount=float(request.data.get("total_amount", 0.0)),
            split_mode=request.data.get("split_mode", "BILL_LEVEL"),
            item_splits_data=request.data.get("item_splits", []),
            bill_split_data=request.data.get("bill_split", {}),
            description=request.data.get("description"),
            placed_at=request.data.get("placed_at"),
            actor_id=request.data.get("actor_id"),
            split_note=request.data.get("split_note"),
        )
        return Response(res, status=status.HTTP_201_CREATED)
    except Exception as e:
        return Response({"error": str(e)}, status=status.HTTP_400_BAD_REQUEST)

@api_view(['POST'])
def blinkit_remove_split(request):
    order_id = request.data.get("order_id")
    if not order_id:
        return Response({"error": "order_id is required."}, status=status.HTTP_400_BAD_REQUEST)

    res = GrocerySplitEngine.remove_split(
        order_id, actor_id=request.data.get("actor_id"), platform_name="Blinkit")
    return Response(res, status=status.HTTP_200_OK)


@api_view(['GET'])
def grocery_order_for_expense(request, expense_id):
    """The saved order behind a grocery expense, so it can be re-split from the group.

    Looks across everyone's orders: the person re-splitting is often not the one
    whose account placed the order.
    """
    expense = Expense.objects.filter(id=expense_id).first()
    if not expense:
        return Response({"error": "No such expense."}, status=status.HTTP_404_NOT_FOUND)
    try:
        notes = json.loads(expense.notes or "")
    except ValueError:
        notes = None
    if not isinstance(notes, dict) or not notes.get("order_id"):
        return Response({"error": "This expense isn't a grocery order."}, status=status.HTTP_404_NOT_FOUND)

    order_id = str(notes["order_id"])
    platform_name = notes.get("platform")
    records = GroceryOrderRecord.objects.filter(order_id=order_id)
    record_platform = RECORD_PLATFORM_BY_LABEL.get(platform_name)
    if record_platform:
        records = records.filter(platform=record_platform)
    record = records.order_by('-id').first()
    if not record:
        return Response({"error": "This order isn't saved any more. Sync it again from Quick Grocery Apps."}, status=status.HTTP_404_NOT_FOUND)

    order = record.to_dict()
    order["existing_split"] = existing_split_for(order_id, platform_name)
    order["is_split"] = order["existing_split"] is not None
    return Response(order, status=status.HTTP_200_OK)
