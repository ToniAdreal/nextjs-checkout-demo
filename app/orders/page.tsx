import { redirect } from "next/navigation";
import OrderList from "@/components/OrderList";
import { ordersForUser } from "@/lib/checkout";
import { currentUser } from "@/lib/http";
import { returnsForUser } from "@/lib/returns";
import { getStore } from "@/lib/store";

export default async function OrdersPage() {
  const user = await currentUser();
  if (!user) redirect("/login");
  const orders = ordersForUser(getStore(), user.id);
  return (
    <main>
      <h1>Your orders</h1>
      <p>
        Signed in as {user.email}. <a href="/">Back to store</a>
      </p>
      <OrderList initialOrders={orders} initialReturns={returnsForUser(getStore(), user.id)} />
    </main>
  );
}
