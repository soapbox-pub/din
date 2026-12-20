//! wl_data_device for both compositors: Smithay's, except that a drag or a
//! selection it refuses is cancelled.
//!
//! Smithay refuses a start_drag whose serial isn't a button or touch still
//! held, which a client sends when the button came up before its drag got
//! going (Chromium does, after a quick click with a twitch on a draggable
//! row), and only logs it: the source never hears `cancelled`, so the client
//! waits on the drag for good. In Chromium the page it began in then ignores
//! the pointer's moves (no hover, only clicks) until it's reloaded. wlroots
//! cancels the source there, as the protocol has it.
//!
//! It refuses a set_selection from a client without the keyboard the same
//! way (a copy that lands before Din's focus does). That client goes on
//! believing it owns the clipboard, and SDL then pastes its own stale copy
//! (empty, once anything else was copied) instead of the selection offered
//! to it. Cancelled, the source is dropped and the next paste reads the
//! clipboard everyone else sees.
//!
//! And Smithay offers the clipboard to a client only as the keyboard comes
//! to it or the clipboard changes, to the wl_data_devices it has by then: a
//! device made once the client has the keyboard hears of no clipboard, and
//! its app pastes nothing (Telegram's Paste stayed greyed out) until either
//! happens again. A device made by the focused client is offered it then,
//! as wlroots does.

/// Offer the clipboard again to the client with the keyboard, if any, as
/// Smithay does when the keyboard comes to it: it goes to every one of its
/// wl_data_devices, whatever owns it (an app, or Din). `focused` is that
/// client.
pub fn reoffer_selection<D>(
    dh: &smithay::reexports::wayland_server::DisplayHandle,
    seat: &smithay::input::Seat<D>,
    focused: Option<smithay::reexports::wayland_server::Client>,
) where
    D: smithay::input::SeatHandler + smithay::wayland::selection::data_device::DataDeviceHandler + 'static,
{
    use smithay::wayland::selection::data_device::set_data_device_focus;
    if let Some(client) = focused {
        // Smithay only offers it when the focus changes.
        set_data_device_focus(dh, seat, None);
        set_data_device_focus(dh, seat, Some(client));
    }
}

/// `delegate_data_device!`, but with a wl_data_device handler that cancels
/// the drags and selections Smithay refuses, and a wl_data_device_manager
/// that offers the clipboard to a device the focused client makes. `$ty`
/// must have a `seat: Seat<$ty>` field.
macro_rules! delegate_data_device_cancelling_refused {
    ($ty:ty) => {
        smithay::reexports::wayland_server::delegate_global_dispatch!($ty: [
            smithay::reexports::wayland_server::protocol::wl_data_device_manager::WlDataDeviceManager: ()
        ] => smithay::wayland::selection::data_device::DataDeviceState);

        impl smithay::reexports::wayland_server::Dispatch<
            smithay::reexports::wayland_server::protocol::wl_data_device_manager::WlDataDeviceManager,
            (),
        > for $ty
        {
            fn request(
                state: &mut Self,
                client: &smithay::reexports::wayland_server::Client,
                resource: &smithay::reexports::wayland_server::protocol::wl_data_device_manager::WlDataDeviceManager,
                request: smithay::reexports::wayland_server::protocol::wl_data_device_manager::Request,
                data: &(),
                dh: &smithay::reexports::wayland_server::DisplayHandle,
                data_init: &mut smithay::reexports::wayland_server::DataInit<'_, Self>,
            ) {
                use smithay::reexports::wayland_server::{Dispatch, Resource, protocol::wl_data_device_manager};
                let new_device = matches!(request, wl_data_device_manager::Request::GetDataDevice { .. });
                <smithay::wayland::selection::data_device::DataDeviceState as Dispatch<
                    wl_data_device_manager::WlDataDeviceManager,
                    (),
                    Self,
                >>::request(state, client, resource, request, data, dh, data_init);
                let focused = state.seat.get_keyboard().is_some_and(|k| k.client_of_object_has_focus(&resource.id()));
                if new_device && focused {
                    $crate::data_device::reoffer_selection(dh, &state.seat, Some(client.clone()));
                }
            }
        }

        smithay::reexports::wayland_server::delegate_dispatch!($ty: [
            smithay::reexports::wayland_server::protocol::wl_data_source::WlDataSource:
                smithay::wayland::selection::data_device::DataSourceUserData
        ] => smithay::wayland::selection::data_device::DataDeviceState);

        impl smithay::reexports::wayland_server::Dispatch<
            smithay::reexports::wayland_server::protocol::wl_data_device::WlDataDevice,
            smithay::wayland::selection::data_device::DataDeviceUserData,
        > for $ty
        {
            fn request(
                state: &mut Self,
                client: &smithay::reexports::wayland_server::Client,
                resource: &smithay::reexports::wayland_server::protocol::wl_data_device::WlDataDevice,
                request: smithay::reexports::wayland_server::protocol::wl_data_device::Request,
                data: &smithay::wayland::selection::data_device::DataDeviceUserData,
                dh: &smithay::reexports::wayland_server::DisplayHandle,
                data_init: &mut smithay::reexports::wayland_server::DataInit<'_, Self>,
            ) {
                use smithay::reexports::wayland_server::{Dispatch, Resource, protocol::wl_data_device};
                let refused = match &request {
                    wl_data_device::Request::StartDrag { source: Some(source), serial, .. } => {
                        let serial = smithay::utils::Serial::from(*serial);
                        let held = state.seat.get_pointer().is_some_and(|p| p.has_grab(serial))
                            || state.seat.get_touch().is_some_and(|t| t.has_grab(serial));
                        (!held).then(|| source.clone())
                    }
                    // Smithay's own test for who may set the selection.
                    wl_data_device::Request::SetSelection { source: Some(source), .. } => {
                        let focused = state
                            .seat
                            .get_keyboard()
                            .is_some_and(|k| k.client_of_object_has_focus(&resource.id()));
                        (!focused).then(|| source.clone())
                    }
                    _ => None,
                };
                <smithay::wayland::selection::data_device::DataDeviceState as Dispatch<
                    wl_data_device::WlDataDevice,
                    smithay::wayland::selection::data_device::DataDeviceUserData,
                    Self,
                >>::request(state, client, resource, request, data, dh, data_init);
                if let Some(source) = refused {
                    if source.is_alive() {
                        source.cancelled();
                    }
                }
            }

            fn destroyed(
                state: &mut Self,
                client: smithay::reexports::wayland_server::backend::ClientId,
                resource: &smithay::reexports::wayland_server::protocol::wl_data_device::WlDataDevice,
                data: &smithay::wayland::selection::data_device::DataDeviceUserData,
            ) {
                <smithay::wayland::selection::data_device::DataDeviceState as smithay::reexports::wayland_server::Dispatch<
                    smithay::reexports::wayland_server::protocol::wl_data_device::WlDataDevice,
                    smithay::wayland::selection::data_device::DataDeviceUserData,
                    Self,
                >>::destroyed(state, client, resource, data);
            }
        }
    };
}

pub(crate) use delegate_data_device_cancelling_refused;
