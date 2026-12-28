package com.eitanliu.javascript.sample.component

import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource

@Composable
fun ActionIconButton(
    @DrawableRes icon: Int,
    @StringRes description: Int,
    enabled: Boolean = true,
    running: Boolean = false,
    onClick: () -> Unit,
) {
    val colors = IconButtonDefaults.iconButtonColors()
    IconButton(
        enabled = enabled && !running,
        colors = if (enabled && running) colors.copy(disabledContentColor = colors.contentColor) else colors,
        onClick = onClick,
    ) {
        Icon(painterResource(icon), contentDescription = stringResource(description))
    }
}
