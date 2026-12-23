package com.eitanliu.javascript.sample.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.colorResource
import com.eitanliu.javascript.sample.R

@Composable
fun SampleTheme(content: @Composable () -> Unit) {
    val defaults = if (isSystemInDarkTheme()) darkColorScheme() else lightColorScheme()
    val primary = colorResource(R.color.primary)
    val surface = colorResource(R.color.surface)
    val onSurface = colorResource(R.color.on_surface)
    MaterialTheme(
        colorScheme = defaults.copy(
            primary = primary,
            onPrimary = colorResource(R.color.on_primary),
            primaryContainer = colorResource(R.color.primary_container),
            onPrimaryContainer = colorResource(R.color.on_primary_container),
            background = surface,
            onBackground = onSurface,
            surface = surface,
            surfaceTint = primary,
            surfaceContainer = colorResource(R.color.surface_container),
            onSurface = onSurface,
            onSurfaceVariant = colorResource(R.color.on_surface_variant),
            outline = colorResource(R.color.outline),
            outlineVariant = colorResource(R.color.outline_variant),
        ),
        content = content,
    )
}
